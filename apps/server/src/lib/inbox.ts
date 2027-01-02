import { senderAllowed, normalizeSubject } from './inbox-sender';
import { resolveAuthEmailFrom } from './auth-email';
// Inbox business logic: thread/message reads + writes, inbound handler,
// outbound send via Cloudflare Email Service.
//
// Reads and writes use the module-level Drizzle database singleton.
// Functions that touch the database are async so API routes can `await`
// them cleanly.
//
// Rules of the road:
// - The inbound handler is idempotent by `external_id` (the RFC 5322
//   Message-ID from the incoming email's own headers). Duplicate
//   deliveries are a no-op; out-of-order events just land in the same
//   thread regardless of arrival order.
// - The compatibility synchronous path sends via the provider first and logs
//   second. Durable mode instead commits message + immutable provider binding
//   as a 202 acceptance, then the runner owns the provider call and outcome.
// - Every successful write publishes to `inboxBus` so SSE subscribers
//   repaint their UI. Publish happens after commit, never before.
// - `external_id` on inbound rows is the sender's Message-ID (used for
//   dedup). Outbound rows have `external_id = NULL`; provider message ids and
//   terminal readback live on the durable delivery row.
//   Threading on inbound replies prefers In-Reply-To / References against
//   known inbound Message-IDs, then falls back to normalized subject +
//   external participant overlap within a 30-day window.

import { type ReasoningCustomerDossier } from './employee-protocol-types';
import crypto from 'crypto';
import {
  and,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';

import { db } from './db';
import type { DBOrTx } from '@/db/types';
import { maybeAutoEnqueueDraftReplyJob } from './agent-jobs';
import { maybeEnqueueInboxDecision } from './inbox-decision-runner';
import { isAttributableHumanEmail, isHumanApprovedDraft } from './inbox-decision-policy';
// Keyset-cursor primitives live in their own pure module (no db dependency) so
// they are unit-testable without the Drizzle singleton. Re-exported here to
// keep existing `@/lib/inbox` imports (routes, listThreads) unchanged.
import { encodeInboxCursor, decodeInboxCursor, inboxKeysetCursorWhere } from './inbox-cursor';
export { encodeInboxCursor, decodeInboxCursor, inboxKeysetCursorWhere };
import {
  classifyInboundEmail,
  computeInboundContentFingerprint,
  detectAuthorityInboundSignal,
  isProtectedInfrastructureSender,
  isStripeReceiptEmail,
  isTrustedFromDomainVerified,
  resolveDuplicateBurstCount,
  resolveUniqueAuthorityPlacementTarget,
  type InboxClassification,
} from './inbox-email-shield';
import {
  applyInboundPlacementTransition,
  findActivePlacementsBySenderDomain,
  verifySiteAuthorityPlacementsLiveWithDb,
  type ActivePlacementMatch,
} from './db/site-authority';
import { retireInboxThreadInTx } from './inbox-thread-retire';
export type { InboxClassification };
import {
  DEFAULT_LOCAL_TRIAGE_DOMAINS,
  extractAutoResponderHeaders,
  extractInboundShieldHeaders,
  isAutoResponderInbound,
  isCloudTriageDisabledByPolicy,
  isCloudTriageDisabledOnDb,
  isKnownSiteCustomerEmail,
  isSelfManagedLocalTriageDomain,
  loadSiteTriagePolicyState,
  parseEmailHeader,
  parseLocalTriageDomainsEnv,
  readInboundHeaderValues,
  type InboundHeaders,
} from './inbox-local-triage';
export {
  DEFAULT_LOCAL_TRIAGE_DOMAINS,
  extractAutoResponderHeaders,
  extractInboundShieldHeaders,
  isAutoResponderInbound,
  isCloudTriageDisabledByPolicy,
  isSelfManagedLocalTriageDomain,
  parseEmailHeader,
  parseLocalTriageDomainsEnv,
  type InboundHeaders,
};
import { publish } from './inbox-bus';
import { hasActiveWidgetSubscribers, publishWidgetEvent } from './widget/bus';
import { sendOfflineGuestReplyEmail } from './widget/guest-email-fallback';
import {
  buildWidgetAttachmentUploadKey,
  validateWidgetAttachment,
  WIDGET_DEFAULT_MAX_ATTACHMENT_BYTES,
  WIDGET_MAX_ATTACHMENTS,
  type ValidatedWidgetAttachment,
} from './widget/attachments';
import {
  assertNewThreadRecipientCount,
  computeNewThreadAvailableAt,
  NEW_THREAD_WINDOW_MS,
  newThreadDailyLimit,
  newThreadPacingSec,
} from './inbox-new-thread-policy';
import { deleteObject, getAttachmentBuffer, putAttachment, safeFilename } from './r2';
import {
  extractTgAttachmentsFromChannelMeta,
  mapTelegramAttachmentsToInboxAttachments,
} from './telegram/attachments';
import { emitSiteEvent } from './events/emit';
import { EmailIntegrationError } from './email-integrations/contracts';
import { rateLimit } from './rate-limit';
import {
  activeSenderAlias,
  resolveBoundV2SendingIntegration,
  resolveCompatibilityEmailSendIntegration,
  resolveEmailSendIntegration,
} from './integrations/email/resolve';
import {
  assertCloudflareEmailSize,
  CloudflareEmailProvider,
  legacyCloudflareEmailBinding,
  legacyCloudflareEmailCreds,
} from './integrations/email/cloudflare';
import { ResendEmailProvider } from './integrations/email/resend';
import {
  EmailSendError,
  type EmailProvider,
  type EmailRecipientSummary,
} from './integrations/types';
import {
  canSubjectFallbackMatchThread,
  isGenericEmailSubject,
  isSpamThread,
  threadHasExternalParticipant,
} from './inbox-threading';
import {
  inboxMessages,
  inboxOutboundDeliveries,
  inboxReceivingDomains,
  inboxThreadDecisions,
  inboxThreads,
  emailProviderConnections,
  emailReceiveAddresses,
  emailSiteChannels,
  discordBots,
  sites,
  siteWebWidgets,
  telegramBots,
  type InboxChannelContext,
  type WebWidgetTheme,
} from '@/db/schema';
import { inboxDrafts } from '@/db/schema/inbox-drafts';
import { ApiError } from './api-error';
import { decrypt } from './crypto';
import {
  checkInboxOutboundSafety,
  htmlToSafetyScanText,
  type InboxChannel,
  type InboxVisibility,
} from './inbox-safety';
import { resolveSiteForbiddenTerms } from './facts';
import { resolveTelegramThreadSafetyContext } from './telegram/safety-context';
import {
  enforceTelegramAutoReplyCap,
  formatTelegramBotBindingKey,
  sendTelegramReplyDirect,
} from './telegram/delivery';
import {
  enforceDiscordAutoReplyCap,
  formatDiscordBotBindingKey,
  mapDiscordSendError,
} from './discord/delivery';
import {
  createThreadFromMessage,
  DiscordApiError,
  sanitizeDiscordThreadName,
  sendChannelMessage,
} from './discord/client';
import { archiveDiscordTicketThread } from './discord/tickets';
import { getSiteInboxBlocklist, isSenderBlocked } from './inbox-blocklist';
import { formatMikaDraftEnvelope, parseMikaDraftBody } from './mika-draft-body';
import { queryCustomerDossier } from './customer-dossier';
import {
  parseRequestedDraftId,
  resolveRequestedDraftState,
  type RequestedDraftStatus,
} from './requested-draft';

export { formatMikaDraftEnvelope, parseMikaDraftBody };

// ─── Types ────────────────────────────────────────────────────────────

export type ThreadStatus = 'open' | 'waiting' | 'snoozed' | 'closed' | 'spam';

export type InboxThreadDecisionSummary = {
  status: 'pending' | 'completed' | 'failed' | 'skipped';
  profile: 'lead_gen' | 'saas_support';
  model: string;
  intent: string | null;
  intent_confidence: number | null;
  quality_score: number | null;
  severity_score: number | null;
  score_confidence: number | null;
  suppress_probability: number | null;
  signals: Record<string, unknown> | null;
  action_taken: 'none' | 'scored_only' | 'suppressed_noise' | 'flagged_urgent' | null;
  evaluated_at: string | null;
};

export type InboxThread = {
  id: number;
  site_id: number;
  channel: InboxChannel;
  visibility: InboxVisibility;
  tg_bot_id: number | null;
  tg_chat_id: number | null;
  tg_topic_id: number | null;
  tg_user_id: number | null;
  tg_username: string | null;
  last_inbound_tg_message_id: number | null;
  human_takeover_until: string | null;
  conversation_key: string | null;
  external_sender_id: string | null;
  external_sender_handle: string | null;
  external_user_id: string | null;
  channel_context_json: InboxChannelContext | null;
  subject: string | null;
  participant_emails: string[];
  status: ThreadStatus;
  classification: InboxClassification | null;
  classification_reason: string | null;
  decision?: InboxThreadDecisionSummary | null;
  snoozed_until: string | null;
  last_message_at: string;
  assignee_email: string | null;
  unread_for_ops: boolean;
  created_at: string;
};

export type InboxMessage = {
  id: number;
  thread_id: number;
  site_id: number;
  external_id: string | null;
  direction: 'inbound' | 'outbound';
  from_email: string | null;
  from_name: string | null;
  sender_handle: string | null;
  channel_meta: Record<string, unknown> | null;
  to_emails: string[];
  cc_emails: string[];
  subject: string | null;
  snippet: string | null;
  received_at: string;
  sent_by_email: string | null;
  created_at: string;
  delivery_uid: string | null;
  delivery_status: InboxDeliveryStatus | null;
  delivery_error_code: string | null;
  delivery_error: string | null;
  provider_message_id: string | null;
  provider_event_status: InboxProviderEventStatus | null;
  provider_event_at: string | null;
};

export type InboxDeliveryStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';
export type InboxProviderEventStatus = 'delivered' | 'bounced' | 'failed' | 'complained';

export type DeliveryAcceptance = {
  uid: string;
  status: InboxDeliveryStatus;
  acceptedAt: string;
};

export type InboxAttachment = {
  filename: string | null;
  content_type: string | null;
  size: number | null;
  storage_key: string | null;
  sha256: string | null;
  content_id: string | null;
  disposition: 'inline' | 'attachment' | null;
  // Set when the attachment's bytes were lost (fetch_failed at the provider,
  // oversized by policy, upload_failed to object storage). NULL means "no
  // attachment recorded an error" — consumers can therefore distinguish
  // "mail had no attachment" from "attachment existed but was lost".
  attachment_error: 'fetch_failed' | 'oversized' | 'upload_failed' | null;
  // True when bytes can still be fetched via R2 storage_key or a live Telegram
  // proxy fallback (even if auto-hydration to R2 failed or exceeded 10 MiB).
  downloadable?: boolean;
};

// In-memory only during inbound processing; _content is never persisted.
export type InboundAttachment = InboxAttachment & { _content: Buffer };

export type InboxMessageBody = {
  text: string | null;
  html: string | null;
  attachments: InboxAttachment[];
  // Where `text` came from. 'body' = the full persisted body_text column;
  // 'snippet_fallback' = legacy row whose body columns were never backfilled,
  // so `text` is only the ≤500-char snippet (truncated === true). Making the
  // fallback explicit is the guard against silent truncation (KEH-277).
  text_source: 'body' | 'snippet_fallback';
  // true iff `text` is NOT the complete message body. Never silently true:
  // consumers must surface it.
  truncated: boolean;
};

export type ParsedInbound = {
  // RFC 5322 Message-ID wrapped in angle brackets. Primary idempotency key.
  // Falsy only when the inbound had no Message-ID header at all — webhook
  // entry point is responsible for synthesising a stable fallback in that
  // case (typically a hash of the raw bytes) before calling us.
  messageId: string;
  envelopeTo: string; // SMTP RCPT TO — the routing key
  from: { email: string; name: string | null };
  to: string[];
  cc: string[];
  subject: string | null;
  text: string | null;
  html: string | null;
  attachments: InboundAttachment[];
  inReplyTo?: string | null;
  references?: string[];
  headers?: InboundHeaders;
  trustedAuthResults?: string | null;
  receivedAt: string; // ISO
};

// ─── Outbound provider resolution (S8b) ───────────────────────────────
//
// The send path goes through the EmailProvider seam (design §3.1). A site
// with an active site_integrations email row sends via that provider
// (Resend or per-site Cloudflare); a site with NO row may use only its
// owner-bound legacy Cloudflare columns. The former global CF_EMAIL_* env
// fallback was removed in S2E because it had no tenant owner.
// A row that exists but fails decrypt/zod throws `integration_config_*`
// (loud, never a silent wrong-account fallback).

async function resolveOutboundChannel(
  numericSiteId: number,
  site: {
    domain?: string | null;
    cfEmailAccountId: string | null;
    cfEmailTokenEncrypted: string | null;
    cfEmailTokenCiphertextKeyId?: string | null;
  },
): Promise<{ provider: EmailProvider; address: string | null; bindingKey: string }> {
  const integration = await resolveEmailSendIntegration(numericSiteId);
  if (integration) return integration;
  if (site.cfEmailAccountId || site.cfEmailTokenEncrypted) {
    const credentials = legacyCloudflareEmailCreds(site);
    return {
      provider: new CloudflareEmailProvider(credentials),
      address: null,
      bindingKey: legacyCloudflareEmailBinding(credentials),
    };
  }
  const platformResendKey = process.env.RESEND_API_KEY?.trim();
  if (process.env.EMAIL_INTEGRATION_V2_ENABLED !== '0' && platformResendKey) {
    const defaultAddr = defaultArcopsMailboxAddress(site.domain ?? '', numericSiteId);
    return {
      provider: new ResendEmailProvider({
        apiKey: platformResendKey,
        signingSecret: 'platform-arcops-default',
        fromDomain: getDefaultMailboxDomain(),
      }),
      address: defaultAddr,
      bindingKey: `platform:arcops_resend:${defaultAddr}`,
    };
  }
  const credentials = legacyCloudflareEmailCreds(site);
  return {
    provider: new CloudflareEmailProvider(credentials),
    address: null,
    bindingKey: legacyCloudflareEmailBinding(credentials),
  };
}

async function resolveBoundOutboundChannel(
  numericSiteId: number,
  site: {
    domain?: string | null;
    cfEmailAccountId: string | null;
    cfEmailTokenEncrypted: string | null;
    cfEmailTokenCiphertextKeyId?: string | null;
  },
  bindingKey: string | null,
): Promise<{ provider: EmailProvider; address: string | null; bindingKey: string }> {
  if (bindingKey?.startsWith('v2:')) {
    return resolveBoundV2SendingIntegration(numericSiteId, bindingKey);
  }
  if (bindingKey?.startsWith('compatibility:')) {
    const compatibility = await resolveCompatibilityEmailSendIntegration(numericSiteId);
    if (!compatibility) throw new Error('compatibility_email_integration_missing');
    return compatibility;
  }
  if (bindingKey?.startsWith('platform:arcops_resend:')) {
    const platformResendKey = process.env.RESEND_API_KEY?.trim();
    if (!platformResendKey) throw new Error('platform_resend_key_missing');
    const defaultAddr =
      bindingKey.slice('platform:arcops_resend:'.length) ||
      defaultArcopsMailboxAddress(site.domain ?? '', numericSiteId);
    return {
      provider: new ResendEmailProvider({
        apiKey: platformResendKey,
        signingSecret: 'platform-arcops-default',
        fromDomain: getDefaultMailboxDomain(),
      }),
      address: defaultAddr,
      bindingKey,
    };
  }
  if (bindingKey?.startsWith('legacy:cloudflare_email:')) {
    const credentials = legacyCloudflareEmailCreds(site);
    return {
      provider: new CloudflareEmailProvider(credentials),
      address: null,
      bindingKey: legacyCloudflareEmailBinding(credentials),
    };
  }
  return resolveOutboundChannel(numericSiteId, site);
}

// ─── Helpers ──────────────────────────────────────────────────────────

function normalizeMessageId(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('<') ? trimmed : `<${trimmed.replace(/[<>]/g, '')}>`;
}

function extractDomain(address: string): string | null {
  const { email } = parseEmailHeader(address);
  const at = email.lastIndexOf('@');
  if (at === -1) return null;
  return email.slice(at + 1);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function asAttachments(value: unknown): InboxAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (!item || typeof item !== 'object') {
      return {
        filename: null,
        content_type: null,
        size: null,
        storage_key: null,
        sha256: null,
        content_id: null,
        disposition: null,
        attachment_error: null,
      };
    }
    const row = item as Record<string, unknown>;
    return {
      filename: typeof row.filename === 'string' ? row.filename : null,
      content_type: typeof row.content_type === 'string' ? row.content_type : null,
      size: typeof row.size === 'number' ? row.size : null,
      storage_key: typeof row.storage_key === 'string' ? row.storage_key : null,
      sha256: typeof row.sha256 === 'string' ? row.sha256 : null,
      content_id: typeof row.content_id === 'string' ? row.content_id : null,
      disposition:
        row.disposition === 'inline'
          ? 'inline'
          : row.disposition === 'attachment'
            ? 'attachment'
            : null,
      attachment_error:
        row.attachment_error === 'fetch_failed' ||
        row.attachment_error === 'oversized' ||
        row.attachment_error === 'upload_failed'
          ? row.attachment_error
          : null,
    };
  });
}

function rowToThread(r: {
  id: number;
  siteId: number;
  channel?: string | null;
  visibility?: string | null;
  tgBotId?: number | null;
  tgChatId?: number | null;
  tgTopicId?: number | null;
  tgUserId?: number | null;
  tgUsername?: string | null;
  lastInboundTgMessageId?: number | null;
  humanTakeoverUntil?: Date | null;
  conversationKey?: string | null;
  externalSenderId?: string | null;
  externalSenderHandle?: string | null;
  externalUserId?: string | null;
  channelContextJson?: InboxChannelContext | null;
  subject: string | null;
  participantEmailsJson: unknown;
  status: string;
  classification?: string | null;
  classificationReason?: string | null;
  snoozedUntil: Date | null;
  lastMessageAt: Date;
  assigneeEmail: string | null;
  unreadForOps: boolean;
  createdAt: Date;
}): InboxThread {
  return {
    id: r.id,
    site_id: r.siteId,
    channel: (r.channel === 'telegram'
      ? 'telegram'
      : r.channel === 'discord'
        ? 'discord'
        : r.channel === 'web_widget'
          ? 'web_widget'
          : 'email') as InboxChannel,
    visibility: (r.visibility === 'public_group' ? 'public_group' : 'private') as InboxVisibility,
    tg_bot_id: r.tgBotId ?? null,
    tg_chat_id: r.tgChatId ?? null,
    tg_topic_id: r.tgTopicId ?? null,
    tg_user_id: r.tgUserId ?? null,
    tg_username: r.tgUsername ?? null,
    last_inbound_tg_message_id: r.lastInboundTgMessageId ?? null,
    human_takeover_until: r.humanTakeoverUntil ? r.humanTakeoverUntil.toISOString() : null,
    conversation_key: r.conversationKey ?? null,
    external_sender_id: r.externalSenderId ?? null,
    external_sender_handle: r.externalSenderHandle ?? null,
    external_user_id: r.externalUserId ?? null,
    channel_context_json: r.channelContextJson ?? null,
    subject: r.subject,
    participant_emails: asStringArray(r.participantEmailsJson),
    status: r.status as ThreadStatus,
    classification: (r.classification as InboxClassification | null | undefined) ?? null,
    classification_reason: r.classificationReason ?? null,
    snoozed_until: r.snoozedUntil ? r.snoozedUntil.toISOString() : null,
    last_message_at: r.lastMessageAt.toISOString(),
    assignee_email: r.assigneeEmail,
    unread_for_ops: r.unreadForOps,
    created_at: r.createdAt.toISOString(),
  };
}

function asChannelMeta(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function rowToMessage(r: {
  id: number;
  threadId: number;
  siteId: number;
  externalId: string | null;
  direction: string;
  fromEmail: string | null;
  fromName: string | null;
  senderHandle?: string | null;
  channelMetaJson?: unknown;
  toEmailsJson: unknown;
  ccEmailsJson: unknown;
  subject: string | null;
  snippet: string | null;
  receivedAt: Date;
  sentByEmail: string | null;
  createdAt: Date;
  deliveryUid?: string | null;
  deliveryStatus?: string | null;
  deliveryErrorCode?: string | null;
  deliveryError?: string | null;
  providerMessageId?: string | null;
  providerEventStatus?: string | null;
  providerEventAt?: Date | null;
}): InboxMessage {
  return {
    id: r.id,
    thread_id: r.threadId,
    site_id: r.siteId,
    external_id: r.externalId,
    direction: r.direction as 'inbound' | 'outbound',
    from_email: r.fromEmail,
    from_name: r.fromName,
    sender_handle: r.senderHandle ?? null,
    channel_meta: asChannelMeta(r.channelMetaJson),
    to_emails: asStringArray(r.toEmailsJson),
    cc_emails: asStringArray(r.ccEmailsJson),
    subject: r.subject,
    snippet: r.snippet,
    received_at: r.receivedAt.toISOString(),
    sent_by_email: r.sentByEmail,
    created_at: r.createdAt.toISOString(),
    delivery_uid: r.deliveryUid ?? null,
    delivery_status: (r.deliveryStatus as InboxDeliveryStatus | null | undefined) ?? null,
    delivery_error_code: r.deliveryErrorCode ?? null,
    delivery_error: r.deliveryError ?? null,
    provider_message_id: r.providerMessageId ?? null,
    provider_event_status:
      (r.providerEventStatus as InboxProviderEventStatus | null | undefined) ?? null,
    provider_event_at: r.providerEventAt?.toISOString() ?? null,
  };
}

function mergeParticipants(existing: string[], incoming: string[]): string[] {
  const set = new Set(existing.map((e) => e.toLowerCase()));
  for (const e of incoming) if (e) set.add(e.toLowerCase());
  return [...set];
}

function toSiteId(siteId: number | string): number {
  return typeof siteId === 'number' ? siteId : Number(siteId);
}

function toThreadId(threadId: number | string): number {
  return typeof threadId === 'number' ? threadId : Number(threadId);
}

// ─── Cursor pagination ────────────────────────────────────────────────
//
// Keyset cursor over (last_message_at DESC, id DESC). Opaque to clients so
// the ordering key can evolve without breaking paginated callers - the CLI /
// agent treats it as a black box returned from one page and handed back on the
// next. The existing idx_inbox_threads_site_status (site_id, status,
// last_message_at) index already serves the DESC range scan; `id` is only a
// tiebreaker for the rare shared-timestamp tie (a heap filter on those few
// rows), so cursor pagination needs NO new DB index. (If a status-filtered
// keyset ever needs full index coverage, adding id to that index is a T2
// schema change - filed as a follow-up, not required here.)
//
// Why keyset over offset: `last_message_at` only moves forward (a thread
// bumps to the top when a new message lands), so offset pagination skips /
// duplicates whenever the inbox churns between pages. A keyset page is
// stable for forward traversal - newly active threads jump to the top
// (already-seen territory) instead of shifting the window.

// ─── Reads ────────────────────────────────────────────────────────────

export async function listThreads(
  siteId: number | string,
  opts: {
    status?: ThreadStatus | 'all';
    channel?: InboxChannel | 'all';
    limit?: number;
    offset?: number;
    cursor?: { lastMessageAt: Date; id: number }; // keyset; overrides offset
    search?: string;
    unread?: boolean;
    assignee?: string; // exact email match; lowercase
    unassigned?: boolean; // assignee_email IS NULL
    from?: string; // sender email present in any inbound message
  } = {},
): Promise<{ threads: InboxThread[]; nextCursor: string | null }> {
  const numericSiteId = toSiteId(siteId);
  // A keyset page must contain at least one returned row when a following
  // page exists; otherwise `last = rows[limit - 1]` would be undefined for
  // a client-supplied `limit=0`. Clamp at the data boundary for every caller.
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const conditions = [eq(inboxThreads.siteId, numericSiteId)];

  if (opts.status && opts.status !== 'all') {
    conditions.push(eq(inboxThreads.status, opts.status));
  }
  if (opts.channel && opts.channel !== 'all') {
    conditions.push(eq(inboxThreads.channel, opts.channel));
  }
  if (opts.search) {
    conditions.push(ilike(inboxThreads.subject, `%${opts.search}%`));
  }
  if (opts.unread === true) {
    conditions.push(eq(inboxThreads.unreadForOps, true));
  }
  if (opts.unassigned === true) {
    conditions.push(sql`${inboxThreads.assigneeEmail} IS NULL`);
  } else if (opts.assignee) {
    conditions.push(eq(inboxThreads.assigneeEmail, opts.assignee.toLowerCase()));
  }
  if (opts.from) {
    const fromEmail = opts.from.toLowerCase();
    conditions.push(sql`EXISTS (
      SELECT 1 FROM ${inboxMessages}
      WHERE ${inboxMessages.threadId} = ${inboxThreads.id}
        AND ${inboxMessages.direction} = 'inbound'
        AND lower(${inboxMessages.fromEmail}) = ${fromEmail}
    )`);
  }

  // Keyset cursor takes precedence over offset (offset is kept for back-compat
  // with the legacy UI / direct API callers). The cursor encodes the last row
  // already seen; the next page is everything strictly before it in
  // (last_message_at DESC, id DESC) order - the row-wise tuple comparison is
  // exactly `lma < cursor.lma OR (lma = cursor.lma AND id < cursor.id)`.
  if (opts.cursor) {
    conditions.push(inboxKeysetCursorWhere(opts.cursor));
  }
  const offset = opts.cursor ? 0 : (opts.offset ?? 0);

  // Fetch one extra row to detect a next page without a separate count query;
  // the extra row is never returned to the caller.
  const rows = await db
    .select()
    .from(inboxThreads)
    .where(and(...conditions))
    .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
    .limit(limit + 1)
    .offset(offset);

  let nextCursor: string | null = null;
  if (rows.length > limit) {
    const last = rows[limit - 1];
    nextCursor = encodeInboxCursor(last.lastMessageAt, last.id);
  }
  const pageRows = rows.slice(0, limit);
  const decisionMap = await loadDecisionsByThreadIds(pageRows.map((r) => r.id));
  return {
    threads: pageRows.map((r) => ({
      ...rowToThread(r),
      decision: decisionMap.get(r.id) ?? null,
    })),
    nextCursor,
  };
}

async function loadDecisionsByThreadIds(
  threadIds: number[],
): Promise<Map<number, InboxThreadDecisionSummary>> {
  const out = new Map<number, InboxThreadDecisionSummary>();
  if (threadIds.length === 0) return out;
  try {
    const rows = await db
      .select({
        threadId: inboxThreadDecisions.threadId,
        status: inboxThreadDecisions.status,
        profile: inboxThreadDecisions.profile,
        model: inboxThreadDecisions.model,
        intent: inboxThreadDecisions.intent,
        intentConfidence: inboxThreadDecisions.intentConfidence,
        qualityScore: inboxThreadDecisions.qualityScore,
        severityScore: inboxThreadDecisions.severityScore,
        scoreConfidence: inboxThreadDecisions.scoreConfidence,
        suppressProbability: inboxThreadDecisions.suppressProbability,
        signalsJson: inboxThreadDecisions.signalsJson,
        actionTaken: inboxThreadDecisions.actionTaken,
        evaluatedAt: inboxThreadDecisions.evaluatedAt,
      })
      .from(inboxThreadDecisions)
      .where(
        and(
          inArray(inboxThreadDecisions.threadId, threadIds),
          sql`${inboxThreadDecisions.messageId} = (
            SELECT im.id
            FROM inbox_messages im
            WHERE im.thread_id = ${inboxThreadDecisions.threadId}
              AND im.direction = 'inbound'
            ORDER BY im.received_at DESC, im.id DESC
            LIMIT 1
          )`,
        ),
      );
    for (const r of rows) {
      out.set(r.threadId, {
        status: r.status as InboxThreadDecisionSummary['status'],
        profile: r.profile as InboxThreadDecisionSummary['profile'],
        model: r.model,
        intent: r.intent ?? null,
        intent_confidence: r.intentConfidence ?? null,
        quality_score: r.qualityScore ?? null,
        severity_score: r.severityScore ?? null,
        score_confidence: r.scoreConfidence ?? null,
        suppress_probability: r.suppressProbability ?? null,
        signals: (r.signalsJson as Record<string, unknown> | null) ?? null,
        action_taken: (r.actionTaken as InboxThreadDecisionSummary['action_taken']) ?? null,
        evaluated_at: r.evaluatedAt ? r.evaluatedAt.toISOString() : null,
      });
    }
  } catch {
    // Unit-test DB mocks and pre-migration rollouts gracefully omit decisions.
  }
  return out;
}

export type ThreadCounts = { open: number; waiting: number; snoozed: number; closed: number };

export async function getThreadCounts(siteId: number | string): Promise<ThreadCounts> {
  const numericSiteId = toSiteId(siteId);
  const rows = await db
    .select({
      status: inboxThreads.status,
      n: sql<number>`count(*)::int`,
    })
    .from(inboxThreads)
    .where(eq(inboxThreads.siteId, numericSiteId))
    .groupBy(inboxThreads.status);

  const counts: ThreadCounts = { open: 0, waiting: 0, snoozed: 0, closed: 0 };
  for (const r of rows) {
    if (r.status in counts) (counts as Record<string, number>)[r.status] = Number(r.n) || 0;
  }
  return counts;
}

export type InboxDraftItem = {
  id: number;
  site_id: number;
  thread_id: number;
  author_user_id: number | null;
  investigation_summary: string | null;
  body_text: string;
  body_html: string | null;
  approval_status: string;
  source: string;
  approved_by_email: string | null;
  approved_at: string | null;
  safety_flags: string[];
  created_at: string;
};

export function getSystemFromEmail(): string {
  return process.env.ARCOPS_SYSTEM_FROM_EMAIL?.trim() || 'noreply@arcops.cc';
}

export function getDefaultMailboxDomain(): string {
  const explicit = process.env.ARCOPS_DEFAULT_MAILBOX_DOMAIN?.trim().toLowerCase();
  if (explicit) return explicit;
  const fromEmail = getSystemFromEmail();
  const at = fromEmail.indexOf('@');
  if (at !== -1) {
    const dom = fromEmail
      .slice(at + 1)
      .trim()
      .toLowerCase();
    if (dom) return dom;
  }
  return 'arcops.cc';
}

function getManagedMailboxDomains(): string[] {
  const raw = process.env.ARCOPS_MANAGED_INBOX_DOMAINS?.trim();
  const list = raw
    ? raw
        .split(',')
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean)
    : [];
  const def = getDefaultMailboxDomain();
  if (!list.includes(def)) list.unshift(def);
  return list;
}

const MAX_EMAIL_LOCAL_PART_LENGTH = 64;

export function legacyArcopsMailboxLabel(domain: string): string {
  const cleanDomain = (domain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '');
  const label = cleanDomain.split('.')[0]?.replace(/[^a-z0-9-]/g, '') || '';
  return label.slice(0, MAX_EMAIL_LOCAL_PART_LENGTH).replace(/-+$/, '');
}

export function defaultArcopsMailboxAddress(domain: string, siteId?: number): string {
  const mailboxDomain = getDefaultMailboxDomain();
  const primaryLabel = legacyArcopsMailboxLabel(domain);
  const hasSiteId = typeof siteId === 'number' && Number.isInteger(siteId) && siteId > 0;
  if (hasSiteId) {
    const suffix = `.${siteId}`;
    const maxSlugLen = MAX_EMAIL_LOCAL_PART_LENGTH - suffix.length;
    const boundedLabel = maxSlugLen > 0 ? primaryLabel.slice(0, maxSlugLen).replace(/-+$/, '') : '';
    return boundedLabel
      ? `${boundedLabel}${suffix}@${mailboxDomain}`
      : `site${suffix}@${mailboxDomain}`;
  }
  if (primaryLabel) return `${primaryLabel}@${mailboxDomain}`;
  return getSystemFromEmail();
}

export function isPlatformAuthEmailSender(
  fromEmail: string,
  managedDomains = getManagedMailboxDomains(),
): boolean {
  const normalized = parseEmailHeader(fromEmail).email.trim().toLowerCase();
  if (!normalized) return false;

  const resolvedAuthEmail = parseEmailHeader(resolveAuthEmailFrom()).email.trim().toLowerCase();
  if (resolvedAuthEmail) {
    if (normalized === resolvedAuthEmail) return true;
    const [authLocal, authDomain] = resolvedAuthEmail.split('@');
    const [fromLocal, fromDomain] = normalized.split('@');
    if (
      authLocal &&
      authDomain &&
      fromLocal &&
      fromDomain === authDomain &&
      (fromLocal.split('+')[0] ?? '') === authLocal
    ) {
      return true;
    }
  }

  const [localPart, domain] = normalized.split('@');
  if (!localPart || !domain) return false;
  const baseLocal = localPart.split('+')[0] ?? '';
  if (baseLocal !== 'auth') return false;
  return managedDomains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

export function resolveManagedMailboxSiteId(
  envelopeTo: string,
  allSites: Array<{ id: number; domain: string; archivedAt?: Date | null }>,
  mailboxDomain = getDefaultMailboxDomain(),
): { siteId: number } | { skipped: true; reason: 'unknown_domain' | 'ambiguous_domain' } {
  const { email } = parseEmailHeader(envelopeTo);
  const localPart = email.split('@')[0]?.toLowerCase() ?? '';
  const baseLocalPart = localPart.split('+')[0] ?? '';
  if (!baseLocalPart) {
    return { skipped: true, reason: 'unknown_domain' };
  }

  // Only canonical dot-namespaced addresses (<slug>.<siteId> or site.<siteId>)
  // are routed for managed mailboxes. Dotless addresses (e.g. huikai@arcops.cc,
  // reviewer@arcops.cc, site-123@arcops.cc) are intentionally rejected so a
  // tenant cannot hijack arbitrary @arcops.cc addresses (including auth OTPs)
  // by setting or renaming their site's domain.
  if (!baseLocalPart.includes('.')) {
    return { skipped: true, reason: 'unknown_domain' };
  }

  const canonicalMatch = baseLocalPart.match(/^([a-z0-9-]+)\.(\d+)$/);
  if (!canonicalMatch) {
    return { skipped: true, reason: 'unknown_domain' };
  }
  const numericId = Number(canonicalMatch[2]);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    return { skipped: true, reason: 'unknown_domain' };
  }
  const site = allSites.find((candidate) => candidate.id === numericId);
  if (!site || site.archivedAt != null) {
    return { skipped: true, reason: 'unknown_domain' };
  }
  const expectedLocal = defaultArcopsMailboxAddress(site.domain, site.id)
    .split('@')[0]
    ?.toLowerCase();
  const normalizedDomain = mailboxDomain.trim().toLowerCase();
  if (
    baseLocalPart === `site.${site.id}` ||
    `${baseLocalPart}@${normalizedDomain}` === `${expectedLocal}@${normalizedDomain}`
  ) {
    return { siteId: site.id };
  }
  return { skipped: true, reason: 'unknown_domain' };
}

export async function getThread(
  siteId: number | string,
  threadId: number | string,
  opts?: { requestedDraftId?: number },
): Promise<{
  thread: InboxThread;
  messages: InboxMessage[];
  drafts: InboxDraftItem[];
  requested_draft?: RequestedDraftStatus | null;
  customer_dossier?: ReasoningCustomerDossier | null;
} | null> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  const [thread] = await db
    .select()
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, numericThreadId), eq(inboxThreads.siteId, numericSiteId)));
  if (!thread) return null;

  const messages = await db
    .select({
      id: inboxMessages.id,
      threadId: inboxMessages.threadId,
      siteId: inboxMessages.siteId,
      externalId: inboxMessages.externalId,
      direction: inboxMessages.direction,
      fromEmail: inboxMessages.fromEmail,
      fromName: inboxMessages.fromName,
      senderHandle: inboxMessages.senderHandle,
      channelMetaJson: inboxMessages.channelMetaJson,
      toEmailsJson: inboxMessages.toEmailsJson,
      ccEmailsJson: inboxMessages.ccEmailsJson,
      subject: inboxMessages.subject,
      snippet: inboxMessages.snippet,
      receivedAt: inboxMessages.receivedAt,
      sentByEmail: inboxMessages.sentByEmail,
      createdAt: inboxMessages.createdAt,
      deliveryUid: inboxOutboundDeliveries.deliveryUid,
      deliveryStatus: inboxOutboundDeliveries.status,
      deliveryErrorCode: inboxOutboundDeliveries.lastErrorCode,
      deliveryError: inboxOutboundDeliveries.lastError,
      providerMessageId: inboxOutboundDeliveries.providerMessageId,
      providerEventStatus: inboxOutboundDeliveries.providerEventStatus,
      providerEventAt: inboxOutboundDeliveries.providerEventAt,
    })
    .from(inboxMessages)
    .leftJoin(inboxOutboundDeliveries, eq(inboxOutboundDeliveries.messageId, inboxMessages.id))
    .where(eq(inboxMessages.threadId, numericThreadId))
    .orderBy(sql`${inboxMessages.receivedAt} ASC`, sql`${inboxMessages.id} ASC`);

  const draftRows = await db
    .select()
    .from(inboxDrafts)
    .where(and(eq(inboxDrafts.threadId, numericThreadId), isNull(inboxDrafts.sentAt)))
    .orderBy(desc(inboxDrafts.createdAt), desc(inboxDrafts.id));

  const mappedMessages = messages.map(rowToMessage);
  const latestOutboundMs = mappedMessages.reduce((maxMs, m) => {
    if (
      m.direction !== 'outbound' ||
      m.delivery_status === 'failed' ||
      m.provider_event_status === 'bounced' ||
      m.provider_event_status === 'failed'
    ) {
      return maxMs;
    }
    const ts = new Date(m.received_at).getTime();
    return Number.isFinite(ts) && ts > maxMs ? ts : maxMs;
  }, 0);

  // Only surface unsent, non-rejected drafts when the thread is not closed/spam AND the draft
  // was created after the most recent non-failed outbound reply on the thread.
  const activeDraftRows =
    thread.status !== 'closed' && thread.status !== 'spam'
      ? draftRows.filter(
          (d) => d.approvalStatus !== 'rejected' && d.createdAt.getTime() > latestOutboundMs,
        )
      : [];

  const drafts: InboxDraftItem[] = activeDraftRows.map((d) => {
    const parsed = parseMikaDraftBody(d.bodyText);
    return {
      id: d.id,
      site_id: d.siteId,
      thread_id: d.threadId,
      author_user_id: d.authorUserId ?? null,
      investigation_summary: parsed.investigationSummary,
      body_text: parsed.bodyText,
      body_html: d.bodyHtml ?? null,
      approval_status: d.approvalStatus ?? 'draft',
      source: d.source ?? 'human',
      approved_by_email: d.approvedByEmail ?? null,
      approved_at: d.approvedAt ? d.approvedAt.toISOString() : null,
      safety_flags: asStringArray(d.safetyFlagsJson),
      created_at: d.createdAt.toISOString(),
    };
  });

  const inboundContact = mappedMessages.find((m) => m.direction === 'inbound');
  let customerDossier: ReasoningCustomerDossier | null = null;
  if (inboundContact?.from_email && typeof (db as { execute?: unknown }).execute === 'function') {
    try {
      customerDossier = await queryCustomerDossier(db, {
        siteId: numericSiteId,
        senderEmail: inboundContact.from_email,
        currentThreadId: numericThreadId,
      });
    } catch {
      customerDossier = null;
    }
  }

  const requestedDraftId = parseRequestedDraftId(opts?.requestedDraftId);
  let requestedDraft: RequestedDraftStatus | null | undefined;
  if (requestedDraftId !== undefined) {
    const activeSet = new Set(activeDraftRows.map((d) => d.id));
    const [reqRow] = await db
      .select()
      .from(inboxDrafts)
      .where(and(eq(inboxDrafts.id, requestedDraftId), eq(inboxDrafts.threadId, numericThreadId)));
    if (reqRow) {
      const parsed = parseMikaDraftBody(reqRow.bodyText);
      requestedDraft = {
        id: reqRow.id,
        approval_status: reqRow.approvalStatus ?? 'draft',
        sent_at: reqRow.sentAt ? reqRow.sentAt.toISOString() : null,
        approved_by_email: reqRow.approvedByEmail ?? null,
        approved_at: reqRow.approvedAt ? reqRow.approvedAt.toISOString() : null,
        body_text: parsed.bodyText,
        state: resolveRequestedDraftState({
          sentAt: reqRow.sentAt,
          approvalStatus: reqRow.approvalStatus,
          approvedByEmail: reqRow.approvedByEmail,
          isActive: activeSet.has(reqRow.id),
        }),
      };
    } else {
      requestedDraft = null;
    }
  }

  const decisionMap = await loadDecisionsByThreadIds([thread.id]);
  return {
    thread: { ...rowToThread(thread), decision: decisionMap.get(thread.id) ?? null },
    messages: mappedMessages,
    drafts,
    ...(requestedDraft !== undefined ? { requested_draft: requestedDraft } : {}),
    customer_dossier: customerDossier,
  };
}

export function isInboxAsyncDeliveryEnabled(): boolean {
  return process.env.INBOX_ASYNC_DELIVERY_ENABLED === '1';
}

function deliveryUidForRequest(recordId?: number): string {
  if (recordId === undefined) return `idl_${crypto.randomUUID().replaceAll('-', '')}`;
  const digest = crypto.createHash('sha256').update(`inbox-delivery:${recordId}`).digest('hex');
  return `idl_${digest.slice(0, 32)}`;
}

function deliveryUidForDedupeKey(key: string): string {
  const digest = crypto.createHash('sha256').update(`inbox-delivery-key:${key}`).digest('hex');
  return `idl_${digest.slice(0, 32)}`;
}

async function findAcceptedDelivery(siteId: number, deliveryUid: string) {
  const [row] = await db
    .select({
      threadId: inboxOutboundDeliveries.threadId,
      messageId: inboxOutboundDeliveries.messageId,
      status: inboxOutboundDeliveries.status,
      acceptedAt: inboxOutboundDeliveries.acceptedAt,
    })
    .from(inboxOutboundDeliveries)
    .where(
      and(
        eq(inboxOutboundDeliveries.siteId, siteId),
        eq(inboxOutboundDeliveries.deliveryUid, deliveryUid),
      ),
    )
    .limit(1);
  return row
    ? {
        threadId: row.threadId,
        messageId: row.messageId,
        delivery: {
          uid: deliveryUid,
          status: row.status as InboxDeliveryStatus,
          acceptedAt: row.acceptedAt.toISOString(),
        },
      }
    : null;
}

export async function findAcceptedInboxDeliveryForRequest(siteId: number, recordId: number) {
  return findAcceptedDelivery(siteId, deliveryUidForRequest(recordId));
}

// Rehydrates an accepted message from durable storage and performs exactly one
// provider call. State transitions and retry policy live in the runner.
export async function deliverQueuedInboxMessage(input: {
  siteId: number;
  messageId: number;
  provider: 'resend' | 'cloudflare_email';
  providerBindingKey: string | null;
  deliveryUid: string;
  headers: Record<string, string>;
  beforeProviderSend?: () => Promise<void>;
}): Promise<{
  providerMessageId: string;
  providerEventStatus?: 'delivered' | 'bounced';
  recipientSummary?: EmailRecipientSummary;
}> {
  const [row] = await db
    .select({
      message: inboxMessages,
      domain: sites.domain,
      cfEmailAccountId: sites.cfEmailAccountId,
      cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      cfEmailTokenCiphertextKeyId: sites.cfEmailTokenCiphertextKeyId,
    })
    .from(inboxMessages)
    .innerJoin(sites, eq(sites.id, inboxMessages.siteId))
    .where(and(eq(inboxMessages.id, input.messageId), eq(inboxMessages.siteId, input.siteId)));
  if (!row) {
    throw new EmailSendError(
      input.provider,
      'message_not_found',
      'Queued message no longer exists.',
      'not_accepted',
      false,
    );
  }

  let outboundChannel: Awaited<ReturnType<typeof resolveOutboundChannel>>;
  try {
    outboundChannel = await resolveBoundOutboundChannel(
      input.siteId,
      row,
      input.providerBindingKey,
    );
  } catch (err) {
    const bindingPaused =
      err instanceof EmailIntegrationError && err.code === 'provider_binding_paused';
    const retryable =
      input.providerBindingKey?.startsWith('v2:') === true &&
      err instanceof EmailIntegrationError &&
      (bindingPaused || err.code === 'oauth_provider_unavailable');
    throw new EmailSendError(
      input.provider,
      bindingPaused
        ? 'provider_binding_paused'
        : err instanceof EmailIntegrationError && err.code === 'provider_binding_retired'
          ? 'provider_binding_retired'
          : 'provider_preflight_failed',
      (err as Error).message,
      'not_accepted',
      retryable,
    );
  }
  const provider = outboundChannel.provider;
  if (
    provider.provider !== input.provider ||
    (input.providerBindingKey !== null &&
      outboundChannel.bindingKey !== input.providerBindingKey) ||
    (outboundChannel.address !== null &&
      (!row.message.fromEmail ||
        !(await senderAllowed(
          input.siteId,
          row.domain,
          outboundChannel,
          row.message.fromEmail,
          activeSenderAlias,
        ))))
  ) {
    throw new EmailSendError(
      input.provider,
      'provider_changed',
      'Email provider binding changed after acceptance. Re-provision the original channel before retrying.',
      'not_accepted',
      input.providerBindingKey?.startsWith('v2:') === true,
    );
  }

  const storedAttachments = asAttachments(row.message.attachmentsJson);
  const attachments = [] as Array<{ filename: string; contentType: string; content: Buffer }>;
  for (let i = 0; i < storedAttachments.length; i++) {
    const attachment = storedAttachments[i];
    if (!attachment.storage_key) {
      throw new EmailSendError(
        input.provider,
        'attachment_missing',
        'Queued attachment has no storage key.',
        'not_accepted',
        false,
      );
    }
    try {
      attachments.push({
        filename: safeFilename(attachment.filename, `attachment-${i}`),
        contentType: attachment.content_type ?? 'application/octet-stream',
        content: await getAttachmentBuffer(attachment.storage_key),
      });
    } catch (err) {
      throw new EmailSendError(
        input.provider,
        'attachment_fetch_failed',
        (err as Error).message,
        'not_accepted',
        true,
      );
    }
  }

  if (!row.message.fromEmail) {
    throw new EmailSendError(
      input.provider,
      'missing_from_email',
      'Queued email message is missing a sender address.',
      'not_accepted',
      false,
    );
  }
  await input.beforeProviderSend?.();
  const result = await provider.send(
    {
      from: row.message.fromEmail,
      to: asStringArray(row.message.toEmailsJson),
      ...(asStringArray(row.message.ccEmailsJson).length > 0
        ? { cc: asStringArray(row.message.ccEmailsJson) }
        : {}),
      subject: row.message.subject ?? '(no subject)',
      ...(row.message.bodyText !== null ? { text: row.message.bodyText } : {}),
      ...(row.message.bodyHtml !== null ? { html: row.message.bodyHtml } : {}),
      ...(Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    },
    { idempotencyKey: input.deliveryUid },
  );
  return {
    providerMessageId: result.messageId,
    ...(result.providerEventStatus ? { providerEventStatus: result.providerEventStatus } : {}),
    ...(result.recipientSummary ? { recipientSummary: result.recipientSummary } : {}),
  };
}

export async function getUnreadCount(siteId: number | string): Promise<number> {
  const numericSiteId = toSiteId(siteId);
  const [row] = await db
    .select({
      n: sql<number>`COALESCE(SUM(CASE WHEN ${inboxThreads.unreadForOps} THEN 1 ELSE 0 END), 0)::int`,
    })
    .from(inboxThreads)
    .where(
      and(
        eq(inboxThreads.siteId, numericSiteId),
        sql`${inboxThreads.status} NOT IN ('closed', 'spam')`,
      ),
    );
  return Number(row?.n ?? 0);
}

export async function getMessageBody(messageId: number | string): Promise<InboxMessageBody> {
  const numericMessageId = toThreadId(messageId);
  const [row] = await db
    .select({
      snippet: inboxMessages.snippet,
      bodyText: inboxMessages.bodyText,
      bodyHtml: inboxMessages.bodyHtml,
      attachmentsJson: inboxMessages.attachmentsJson,
      channelMetaJson: inboxMessages.channelMetaJson,
    })
    .from(inboxMessages)
    .where(eq(inboxMessages.id, numericMessageId));
  if (!row) throw new Error(`message ${messageId} not found`);

  const tgAttachments = extractTgAttachmentsFromChannelMeta(row.channelMetaJson);
  const tgFileIds = new Set(tgAttachments.map((att) => att.fileId));
  const rawStoredList = Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [];
  const storedAttachments = asAttachments(row.attachmentsJson).map((att, idx) => {
    const rawItem = rawStoredList[idx] as { tg_file_id?: unknown } | null | undefined;
    const rawTgFileId =
      rawItem && typeof rawItem.tg_file_id === 'string' && rawItem.tg_file_id.trim()
        ? rawItem.tg_file_id.trim()
        : null;
    const hasLiveTgProxy =
      (rawTgFileId !== null && tgFileIds.has(rawTgFileId)) ||
      (rawTgFileId === null && Boolean(tgAttachments[idx]?.fileId));
    return {
      ...att,
      downloadable: Boolean(att.storage_key) || hasLiveTgProxy,
    };
  });
  const attachments =
    storedAttachments.length > 0
      ? storedAttachments
      : mapTelegramAttachmentsToInboxAttachments(tgAttachments);

  // Body columns are the source of truth. Unbackfilled legacy rows have
  // body_text = NULL — fall back to the snippet so the UI still renders
  // something, but SAY so (truncated: true) instead of silently passing the
  // snippet off as the full body. Run scripts/backfill-resend-bodies.ts to
  // populate history.
  if (row.bodyText !== null || row.bodyHtml !== null) {
    return {
      text: row.bodyText,
      html: row.bodyHtml,
      attachments,
      text_source: 'body',
      truncated: false,
    };
  }
  return {
    text: row.snippet,
    html: null,
    attachments,
    text_source: 'snippet_fallback',
    truncated: true,
  };
}

async function emitInboxMessageReceivedNotification(params: {
  siteId: number;
  threadId: number;
  messageId: number;
  fromEmail: string;
  fromName: string | null;
  subject: string | null;
  snippet: string;
}): Promise<void> {
  try {
    await emitSiteEvent(params.siteId, 'inbox.message.received', {
      threadId: params.threadId,
      messageId: params.messageId,
      fromEmail: params.fromEmail,
      fromName: params.fromName,
      subject: params.subject ?? '',
      snippet: params.snippet,
    });
  } catch (err) {
    console.error(
      `[inbox] emit message.received failed site=${params.siteId} thread=${params.threadId}: ${(err as Error).message}`,
    );
  }
}

export async function isCloudTriageDisabledForSite(
  siteId: number,
  opts?: {
    dbHandle?: DBOrTx;
    domain?: string | null;
    orgId?: string | null;
  },
): Promise<boolean> {
  return isCloudTriageDisabledOnDb(opts?.dbHandle ?? db, siteId, {
    domain: opts?.domain,
    orgId: opts?.orgId,
  });
}

// ─── Inbound webhook ──────────────────────────────────────────────────

type InboundResult =
  | { siteId: number; threadId: number; messageId: number }
  | { skipped: true; reason: string };

export type InboundRoute =
  | {
      siteId: number;
      expectedAddress: string;
    }
  | {
      siteId: number;
      expectedAddress: string;
      orgId: string;
      connectionId: number;
      connectionUid: string;
      authorizationVersion: number;
      channelId: number;
      channelUid: string;
      bindingVersion: number;
      addressUid: string;
    };

export type InboundRecipientResolution =
  | { siteId: number }
  | { skipped: true; reason: 'bad_recipient' | 'ambiguous_domain' | 'unknown_domain' };

/**
 * Independently resolve which site owns an inbound SMTP envelope recipient
 * using managed mailbox routing, explicit `inbox_receiving_domains`, or
 * unambiguous `sites.domain` ownership.
 */
export async function resolveInboundRecipientSiteId(
  envelopeTo: string,
): Promise<InboundRecipientResolution> {
  const recipientDomain = extractDomain(envelopeTo);
  if (!recipientDomain) return { skipped: true, reason: 'bad_recipient' };

  const managedDomains = getManagedMailboxDomains();
  const isManagedRecipientDomain = managedDomains.some(
    (d) => recipientDomain === d || recipientDomain.endsWith(`.${d}`),
  );

  if (isManagedRecipientDomain) {
    const mailboxDomain = getDefaultMailboxDomain();
    const allSites = await db
      .select({ id: sites.id, domain: sites.domain, archivedAt: sites.archivedAt })
      .from(sites);
    const resolved = resolveManagedMailboxSiteId(envelopeTo, allSites, mailboxDomain);
    if ('siteId' in resolved) {
      return { siteId: resolved.siteId };
    }
    if (resolved.reason === 'ambiguous_domain') {
      console.warn(`[inbox] ambiguous managed recipient address: ${envelopeTo}`);
      return { skipped: true, reason: 'ambiguous_domain' };
    }
    return { skipped: true, reason: 'unknown_domain' };
  }

  const [explicit] = await db
    .select({ siteId: inboxReceivingDomains.siteId })
    .from(inboxReceivingDomains)
    .where(eq(inboxReceivingDomains.domain, recipientDomain));
  if (explicit) {
    return { siteId: explicit.siteId };
  }

  const candidates = await db
    .select({ id: sites.id })
    .from(sites)
    .where(eq(sites.domain, recipientDomain))
    .limit(2);
  if (candidates.length === 1) {
    return { siteId: candidates[0]!.id };
  }
  if (candidates.length > 1) {
    console.warn(`[inbox] ambiguous legacy recipient domain: ${recipientDomain}`);
    return { skipped: true, reason: 'ambiguous_domain' };
  }
  console.warn(`[inbox] unknown recipient domain: ${recipientDomain}`);
  return { skipped: true, reason: 'unknown_domain' };
}

export async function handleInboundWebhook(
  parsed: ParsedInbound,
  route?: InboundRoute,
): Promise<InboundResult> {
  // Route on the SMTP envelope recipient — that's what CF Email Routing
  // actually delivered to us. The To header may list multiple addresses
  // but only one of them triggered this delivery.
  const recipientDomain = extractDomain(parsed.envelopeTo);
  if (!recipientDomain) return { skipped: true, reason: 'bad_recipient' };

  const managedDomains = getManagedMailboxDomains();
  const isManagedRecipientDomain = managedDomains.some(
    (d) => recipientDomain === d || recipientDomain.endsWith(`.${d}`),
  );

  // Never ingest platform authentication emails (OTP sign-in codes, invites)
  // into any tenant mailbox on managed domains, regardless of whether delivery
  // arrived via explicit v2 route, inboxReceivingDomains, or managed routing.
  if (isManagedRecipientDomain && isPlatformAuthEmailSender(parsed.from.email, managedDomains)) {
    console.warn(`[inbox] blocked platform auth email to managed domain: ${parsed.envelopeTo}`);
    return { skipped: true, reason: 'auth_email_blocked' };
  }

  // v2 webhooks resolve an exact active receive address before parsing the
  // message body. Compatibility webhooks retain the legacy domain lookup.
  let siteId: number | null = route?.siteId ?? null;
  if (route && parsed.envelopeTo.toLowerCase() !== route.expectedAddress.toLowerCase()) {
    return { skipped: true, reason: 'recipient_channel_mismatch' };
  }
  if (!route) {
    const resolved = await resolveInboundRecipientSiteId(parsed.envelopeTo);
    if ('skipped' in resolved) return resolved;
    siteId = resolved.siteId;
  }
  if (siteId === null) {
    console.warn(`[inbox] unknown recipient domain: ${recipientDomain}`);
    return { skipped: true, reason: 'unknown_domain' };
  }

  const fromEmail = parsed.from.email.toLowerCase();
  const fromName = parsed.from.name;
  const toEmails = parsed.to.map((r) => r.toLowerCase());
  const ccEmails = parsed.cc.map((c) => c.toLowerCase());
  const subject = parsed.subject || '';
  const normSubject = normalizeSubject(subject);
  const receivedAt = new Date(parsed.receivedAt);
  const blockedSenders = await getSiteInboxBlocklist(siteId).catch(() => [] as string[]);
  const senderBlocked = isSenderBlocked(fromEmail, blockedSenders);

  // Thread matching: same site, same normalized subject, at least one
  // participant overlap within the last 30 days. `participant_emails_json`
  // is a JSON array; we pull candidates by subject match and then
  // intersect in JS — the set is small (tens of open threads per site).
  const referenceIds = [
    ...new Set(
      [parsed.inReplyTo, ...(parsed.references ?? [])]
        .map(normalizeMessageId)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  let threadId: number | null = null;
  if (referenceIds.length > 0) {
    const referencedMessages = await db
      .select({
        externalId: inboxMessages.externalId,
        threadId: inboxMessages.threadId,
        threadChannel: inboxThreads.channel,
        threadChannelContextJson: inboxThreads.channelContextJson,
        threadStatus: inboxThreads.status,
        threadClassification: inboxThreads.classification,
      })
      .from(inboxMessages)
      .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
      .where(
        and(
          eq(inboxMessages.siteId, siteId),
          eq(inboxThreads.channel, 'email'),
          sql`COALESCE((${inboxThreads.channelContextJson}->>'guest')::boolean, false) = false`,
          sql`COALESCE((${inboxThreads.channelContextJson}->>'email_verified')::boolean, true) = true`,
          inArray(inboxMessages.externalId, referenceIds),
        ),
      );
    const referencedThreadByMessageId = new Map(
      referencedMessages.map((message) => [message.externalId, message]),
    );
    for (const referenceId of referenceIds) {
      const ref = referencedThreadByMessageId.get(referenceId);
      if (
        ref?.threadId != null &&
        ref.threadChannel === 'email' &&
        ref.threadChannelContextJson?.guest !== true &&
        ref.threadChannelContextJson?.email_verified !== false &&
        !isSpamThread({ status: ref.threadStatus, classification: ref.threadClassification })
      ) {
        threadId = ref.threadId;
        break;
      }
    }
  }

  const nowForThreading = new Date();
  const candidates =
    threadId === null && normSubject && !isGenericEmailSubject(normSubject)
      ? await db
          .select({
            id: inboxThreads.id,
            channel: inboxThreads.channel,
            channelContextJson: inboxThreads.channelContextJson,
            participantEmailsJson: inboxThreads.participantEmailsJson,
            status: inboxThreads.status,
            classification: inboxThreads.classification,
            lastMessageAt: inboxThreads.lastMessageAt,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'email'),
              sql`COALESCE((${inboxThreads.channelContextJson}->>'guest')::boolean, false) = false`,
              sql`COALESCE((${inboxThreads.channelContextJson}->>'email_verified')::boolean, true) = true`,
              sql`LOWER(COALESCE(${inboxThreads.subject}, '')) = ${normSubject}`,
              ne(inboxThreads.status, 'spam'),
              or(isNull(inboxThreads.classification), ne(inboxThreads.classification, 'spam')),
              sql`${inboxThreads.lastMessageAt} >= NOW() - INTERVAL '30 days'`,
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      : [];

  const incomingParticipants = [fromEmail, ...toEmails, ...ccEmails].filter(Boolean);
  if (threadId === null) {
    for (const c of candidates) {
      if (!canSubjectFallbackMatchThread(c, nowForThreading)) continue;
      const existing = asStringArray(c.participantEmailsJson);
      // The site's own support address appears in every conversation, so using
      // all To/Cc participants as an overlap key can merge two unrelated
      // customers who happen to use the same subject. Only the inbound sender
      // (or a previously recorded external Cc participant now sending) is a
      // valid heuristic fallback when reply headers are unavailable.
      if (threadHasExternalParticipant(existing, fromEmail)) {
        threadId = c.id;
        break;
      }
    }
  }

  const [siteMetaRows, existingThreadMetaRows, isKnownCustomer] = await Promise.all([
    db
      .select({ orgId: sites.orgId, domain: sites.domain })
      .from(sites)
      .where(eq(sites.id, siteId))
      .limit(1)
      .catch(() => []),
    threadId !== null
      ? db
          .select({
            status: inboxThreads.status,
            classification: inboxThreads.classification,
          })
          .from(inboxThreads)
          .where(eq(inboxThreads.id, threadId))
          .limit(1)
          .catch(() => [])
      : Promise.resolve([]),
    isKnownSiteCustomerEmail(db, siteId, fromEmail).catch(() => false),
  ]);

  const siteMeta = siteMetaRows[0];
  const siteDomain = siteMeta?.domain ?? null;
  const siteOrgId = (route && 'orgId' in route ? route.orgId : siteMeta?.orgId) ?? null;
  const existingThreadMeta = existingThreadMetaRows[0];
  const isExistingActiveThread = Boolean(
    existingThreadMeta &&
    existingThreadMeta.status !== 'spam' &&
    existingThreadMeta.classification !== 'marketing' &&
    existingThreadMeta.classification !== 'phishing' &&
    existingThreadMeta.classification !== 'spam',
  );
  const isProtectedSender = isProtectedInfrastructureSender(fromEmail, siteDomain);
  const senderDomain = extractDomain(fromEmail);
  const replyToHeaderValues = readInboundHeaderValues(parsed.headers, 'reply-to');
  let replyToDomain: string | null = null;
  for (const rawReplyTo of replyToHeaderValues) {
    for (const part of rawReplyTo.split(',')) {
      const dom = extractDomain(part);
      if (dom) {
        replyToDomain = dom;
        break;
      }
    }
    if (replyToDomain) break;
  }
  const inboundIsStripeReceipt = isStripeReceiptEmail(fromEmail, subject, parsed.text);
  let matchedPlacements: ActivePlacementMatch[] = [];
  try {
    matchedPlacements = await findActivePlacementsBySenderDomain(db, {
      siteId,
      orgId: siteOrgId,
      senderDomain,
      replyToDomain,
      receiptText: inboundIsStripeReceipt ? `${subject}\n${parsed.text ?? ''}` : null,
    });
  } catch (err) {
    console.warn(
      `[inbox] authority placement lookup failed site=${siteId}: ${(err as Error).message}`,
    );
  }
  const fromDomainVerified = isTrustedFromDomainVerified({
    fromEmail,
    headers: parsed.headers,
    trustedAuthResults: parsed.trustedAuthResults,
  });
  const verifiedAuthorityMatches = fromDomainVerified
    ? matchedPlacements.filter((p) => p.matchedBy === 'sender_domain')
    : [];
  const { target: uniqueVerifiedPlacement, ambiguous: ambiguousVerifiedMatches } =
    resolveUniqueAuthorityPlacementTarget(verifiedAuthorityMatches, {
      subject,
      bodyText: parsed.text,
      bodyHtml: parsed.html,
    });
  const reviewAuthorityMatches = [
    ...matchedPlacements.filter((p) => !fromDomainVerified || p.matchedBy !== 'sender_domain'),
    ...ambiguousVerifiedMatches,
  ];
  const isMatchedAuthorityPlacement = verifiedAuthorityMatches.length > 0;
  const contentFingerprint = computeInboundContentFingerprint(
    subject,
    parsed.text,
    parsed.html,
    parsed.attachments,
  );

  const COMMON_WEBMAIL_DOMAINS = new Set([
    'gmail.com',
    'googlemail.com',
    'yahoo.com',
    'outlook.com',
    'hotmail.com',
    'live.com',
    'icloud.com',
    'me.com',
    'qq.com',
    '163.com',
    '126.com',
    'proton.me',
    'protonmail.com',
  ]);

  let duplicateBurstCount = 0;
  if (
    contentFingerprint &&
    siteOrgId &&
    !isKnownCustomer &&
    !isExistingActiveThread &&
    !isProtectedSender &&
    !isMatchedAuthorityPlacement
  ) {
    const burstCutoff = new Date(receivedAt.getTime() - 24 * 60 * 60 * 1000);
    const senderDomain = fromEmail.includes('@')
      ? fromEmail.slice(fromEmail.lastIndexOf('@') + 1)
      : '';
    const useDomainMatch = Boolean(senderDomain && !COMMON_WEBMAIL_DOMAINS.has(senderDomain));
    const burstRows = await db
      .select({
        totalCount: sql<number>`count(*)::int`,
        sameSiteExactSenderCount: sql<number>`count(*) FILTER (WHERE ${inboxMessages.siteId} = ${siteId} AND lower(coalesce(${inboxMessages.fromEmail}, '')) = ${fromEmail})::int`,
        sameSiteDomainCount: useDomainMatch
          ? sql<number>`count(*) FILTER (WHERE ${inboxMessages.siteId} = ${siteId} AND lower(coalesce(${inboxMessages.fromEmail}, '')) LIKE ${`%@${senderDomain}`})::int`
          : sql<number>`0::int`,
        crossSiteCount: sql<number>`count(*) FILTER (WHERE ${inboxMessages.siteId} <> ${siteId})::int`,
        sameExactSenderCount: sql<number>`count(*) FILTER (WHERE lower(coalesce(${inboxMessages.fromEmail}, '')) = ${fromEmail})::int`,
        sameDomainCount: useDomainMatch
          ? sql<number>`count(*) FILTER (WHERE lower(coalesce(${inboxMessages.fromEmail}, '')) LIKE ${`%@${senderDomain}`})::int`
          : sql<number>`0::int`,
      })
      .from(inboxMessages)
      .innerJoin(sites, eq(inboxMessages.siteId, sites.id))
      .innerJoin(inboxThreads, eq(inboxMessages.threadId, inboxThreads.id))
      .where(
        and(
          eq(sites.orgId, siteOrgId),
          eq(inboxMessages.direction, 'inbound'),
          eq(inboxMessages.contentFingerprint, contentFingerprint),
          gte(inboxMessages.receivedAt, burstCutoff),
          sql`coalesce(${inboxThreads.classification}, '') <> 'auto_reply'`,
        ),
      )
      .catch(() => []);
    const burstStats = burstRows?.[0];
    duplicateBurstCount = resolveDuplicateBurstCount({
      totalMatches: Number(burstStats?.totalCount ?? 0) || 0,
      sameSiteExactSenderMatches: Number(burstStats?.sameSiteExactSenderCount ?? 0) || 0,
      sameSiteDomainMatches: Number(burstStats?.sameSiteDomainCount ?? 0) || 0,
      crossSiteMatches: Number(burstStats?.crossSiteCount ?? 0) || 0,
      sameExactSenderMatches: Number(burstStats?.sameExactSenderCount ?? 0) || 0,
      sameDomainMatches: Number(burstStats?.sameDomainCount ?? 0) || 0,
    });
  }

  const shieldVerdict = classifyInboundEmail({
    fromEmail,
    fromName,
    siteDomain,
    subject,
    bodyText: parsed.text,
    bodyHtml: parsed.html,
    attachments: parsed.attachments,
    headers: parsed.headers,
    trustedAuthResults: parsed.trustedAuthResults,
    isKnownCustomer,
    isExistingActiveThread,
    isProtectedSender,
    isMatchedAuthorityPlacement,
    duplicateBurstCount,
  });

  // For DMARC/SPF-verified protected infrastructure senders (e.g. noreply@notify.cloudflare.com),
  // senders matched to an active Authority placement (e.g. noreply@saashub.com),
  // or exempted transactional verification/OTP emails (e.g. no-reply@substack.com),
  // bypass machine-sender / bulk-header suppression while still blocking true bounces and OOO loops.
  const isTransactionalVerificationExempt =
    shieldVerdict.reason === 'transactional_verification_exempt' ||
    shieldVerdict.signals.includes('transactional_verification_exempt');
  const autoResponder = isAutoResponderInbound({
    fromEmail,
    subject,
    headers: parsed.headers,
    ignoreNoReplyPrefix: shieldVerdict.signals.includes('protected_sender'),
    allowAutomatedNotification: isMatchedAuthorityPlacement || isTransactionalVerificationExempt,
  });

  const shieldBlocksInbound =
    shieldVerdict.classification === 'marketing' ||
    shieldVerdict.classification === 'phishing' ||
    shieldVerdict.classification === 'spam';

  const effectiveClassification: InboxClassification = senderBlocked
    ? 'spam'
    : autoResponder && !shieldBlocksInbound
      ? 'auto_reply'
      : shieldVerdict.classification;
  const effectiveClassificationReason: string | null = senderBlocked
    ? 'sender_blocklist'
    : autoResponder && !shieldBlocksInbound
      ? 'auto_responder'
      : shieldVerdict.reason;
  const inboundThreadStatus: ThreadStatus = senderBlocked
    ? 'spam'
    : autoResponder && !shieldBlocksInbound
      ? 'closed'
      : shieldVerdict.threadStatus;
  const suppressNotify = senderBlocked || autoResponder || shieldVerdict.suppressNotify;
  const inboundUnreadForOps = !suppressNotify;
  const emailShieldMeta = {
    classification: effectiveClassification,
    reason: effectiveClassificationReason,
    signals: shieldVerdict.signals,
    is_known_customer: isKnownCustomer,
    is_protected_sender: isProtectedSender,
    suppress_auto_draft: Boolean(suppressNotify || shieldVerdict.suppressAutoDraft),
    duplicate_burst_count: duplicateBurstCount,
    ...(reviewAuthorityMatches.length > 0
      ? {
          authority_review_candidates: reviewAuthorityMatches.map((p) => ({
            placement_id: p.id,
            placement_key: p.placementKey,
            source_domain: p.sourceDomain,
            matched_by: p.matchedBy,
          })),
        }
      : {}),
  };

  // Wrap thread upsert + message insert + status refresh in a single
  // transaction so a crash between them can't leave an orphan message
  // with a stale thread timestamp.
  const result = await db.transaction(async (tx) => {
    if (route && 'orgId' in route) {
      const [lockedSite] = await tx
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, route.siteId), eq(sites.orgId, route.orgId)))
        .for('update')
        .limit(1);
      if (!lockedSite) return { skippedReason: 'inbound_channel_retired' as const };

      const [lockedConnection] = await tx
        .select({ id: emailProviderConnections.id })
        .from(emailProviderConnections)
        .where(
          and(
            eq(emailProviderConnections.id, route.connectionId),
            eq(emailProviderConnections.connectionUid, route.connectionUid),
            eq(emailProviderConnections.orgId, route.orgId),
            eq(emailProviderConnections.authorizationVersion, route.authorizationVersion),
            ne(emailProviderConnections.status, 'disconnected'),
          ),
        )
        .for('update')
        .limit(1);
      if (!lockedConnection) return { skippedReason: 'inbound_channel_retired' as const };

      const [lockedChannel] = await tx
        .select({ id: emailSiteChannels.id })
        .from(emailSiteChannels)
        .where(
          and(
            eq(emailSiteChannels.id, route.channelId),
            eq(emailSiteChannels.channelUid, route.channelUid),
            eq(emailSiteChannels.orgId, route.orgId),
            eq(emailSiteChannels.siteId, route.siteId),
            eq(emailSiteChannels.connectionId, route.connectionId),
            eq(emailSiteChannels.direction, 'receive'),
            eq(emailSiteChannels.bindingVersion, route.bindingVersion),
            eq(emailSiteChannels.status, 'active'),
          ),
        )
        .for('update')
        .limit(1);
      if (!lockedChannel) return { skippedReason: 'inbound_channel_retired' as const };

      const [lockedAddress] = await tx
        .select({ id: emailReceiveAddresses.id })
        .from(emailReceiveAddresses)
        .where(
          and(
            eq(emailReceiveAddresses.addressUid, route.addressUid),
            eq(emailReceiveAddresses.orgId, route.orgId),
            eq(emailReceiveAddresses.siteId, route.siteId),
            eq(emailReceiveAddresses.channelId, route.channelId),
            eq(emailReceiveAddresses.address, route.expectedAddress.toLowerCase()),
            eq(emailReceiveAddresses.status, 'active'),
          ),
        )
        .for('update')
        .limit(1);
      if (!lockedAddress) return { skippedReason: 'inbound_channel_retired' as const };
    }

    let tid: number;
    let createdThread = false;
    const snippet = (parsed.text || subject || '').slice(0, 500) || null;
    // Strip _content (in-memory Buffer) before persisting; storage_key/sha256 are null until R2 upload completes.
    const storedAttachments = parsed.attachments.map(({ _content: _, ...rest }) => rest);
    const attachmentsJson = storedAttachments.length ? storedAttachments : null;

    if (threadId) {
      tid = threadId;
      const [existing] = await tx
        .select({
          participantEmailsJson: inboxThreads.participantEmailsJson,
          lastMessageAt: inboxThreads.lastMessageAt,
          unreadForOps: inboxThreads.unreadForOps,
          status: inboxThreads.status,
          snoozedUntil: inboxThreads.snoozedUntil,
          classification: inboxThreads.classification,
          classificationReason: inboxThreads.classificationReason,
        })
        .from(inboxThreads)
        .where(eq(inboxThreads.id, tid))
        .for('update');
      if (!existing) throw new Error('thread_not_found');

      const insertedMessage = await tx
        .insert(inboxMessages)
        .values({
          threadId: tid,
          siteId,
          externalId: parsed.messageId,
          direction: 'inbound',
          fromEmail,
          fromName,
          toEmailsJson: toEmails,
          ccEmailsJson: ccEmails,
          subject: subject || null,
          snippet,
          bodyText: parsed.text,
          bodyHtml: parsed.html,
          attachmentsJson,
          contentFingerprint: shieldVerdict.contentFingerprint,
          channelMetaJson: { email_shield: emailShieldMeta },
          receivedAt,
        })
        .onConflictDoNothing({ target: inboxMessages.externalId })
        .returning({ id: inboxMessages.id });

      if (insertedMessage.length === 0) {
        const [existingMessage] = await tx
          .select({
            id: inboxMessages.id,
            threadId: inboxMessages.threadId,
            siteId: inboxMessages.siteId,
          })
          .from(inboxMessages)
          .where(eq(inboxMessages.externalId, parsed.messageId));
        if (!existingMessage) throw new Error('duplicate_message_missing');

        if (existingMessage.siteId !== siteId) {
          return {
            threadId: tid,
            messageId: existingMessage.id,
            isDup: true,
            crossSiteConflict: true,
          };
        }
        return {
          threadId: existingMessage.threadId,
          messageId: existingMessage.id,
          isDup: true,
          crossSiteConflict: false,
        };
      }

      const merged = mergeParticipants(
        asStringArray(existing.participantEmailsJson),
        incomingParticipants,
      );
      // Any non-auto-responder inbound wakes the thread back to 'open',
      // regardless of prior state — a customer follow-up on a
      // closed/waiting/snoozed thread means we need to look at it again.
      // For auto-responders or suppressed noise on existing active customer
      // threads, keep status, unreadForOps, snoozedUntil, and classification
      // intact so an existing customer inquiry isn't hidden or downgraded.
      const existingIsActiveCustomerThread =
        existing.status === 'open' ||
        existing.status === 'waiting' ||
        existing.status === 'snoozed' ||
        existing.classification === 'support';
      const preserveExistingState =
        !senderBlocked && (autoResponder || (suppressNotify && existingIsActiveCustomerThread));
      if (
        !preserveExistingState &&
        (inboundThreadStatus === 'spam' || inboundThreadStatus === 'closed')
      ) {
        await tx
          .update(inboxThreads)
          .set({
            participantEmailsJson: merged,
            lastMessageAt: receivedAt,
          })
          .where(eq(inboxThreads.id, tid));
        await retireInboxThreadInTx(tx, {
          siteId,
          threadId: tid,
          status: inboundThreadStatus,
          now: receivedAt,
          classification: effectiveClassification,
          classificationReason: effectiveClassificationReason,
          lockThread: false,
        });
      } else {
        await tx
          .update(inboxThreads)
          .set({
            participantEmailsJson: merged,
            lastMessageAt: receivedAt,
            unreadForOps: preserveExistingState ? existing.unreadForOps : inboundUnreadForOps,
            status: preserveExistingState ? existing.status : inboundThreadStatus,
            snoozedUntil: preserveExistingState ? existing.snoozedUntil : null,
            classification: preserveExistingState
              ? (existing.classification ?? 'support')
              : effectiveClassification,
            classificationReason: preserveExistingState
              ? existing.classificationReason
              : effectiveClassificationReason,
          })
          .where(eq(inboxThreads.id, tid));
      }

      return {
        threadId: tid,
        messageId: insertedMessage[0].id,
        isDup: false,
        crossSiteConflict: false,
      };
    }

    const merged = mergeParticipants([], incomingParticipants);
    const [inserted] = await tx
      .insert(inboxThreads)
      .values({
        siteId,
        subject: subject || null,
        participantEmailsJson: merged,
        status: inboundThreadStatus,
        lastMessageAt: receivedAt,
        unreadForOps: inboundUnreadForOps,
        classification: effectiveClassification,
        classificationReason: effectiveClassificationReason,
      })
      .returning({ id: inboxThreads.id });
    tid = inserted.id;
    createdThread = true;

    const insertedMessage = await tx
      .insert(inboxMessages)
      .values({
        threadId: tid,
        siteId,
        externalId: parsed.messageId,
        direction: 'inbound',
        fromEmail,
        fromName,
        toEmailsJson: toEmails,
        ccEmailsJson: ccEmails,
        subject: subject || null,
        snippet,
        bodyText: parsed.text,
        bodyHtml: parsed.html,
        attachmentsJson,
        contentFingerprint: shieldVerdict.contentFingerprint,
        channelMetaJson: { email_shield: emailShieldMeta },
        receivedAt,
      })
      .onConflictDoNothing({ target: inboxMessages.externalId })
      .returning({ id: inboxMessages.id });

    if (insertedMessage.length === 0) {
      const [existingMessage] = await tx
        .select({
          id: inboxMessages.id,
          threadId: inboxMessages.threadId,
          siteId: inboxMessages.siteId,
        })
        .from(inboxMessages)
        .where(eq(inboxMessages.externalId, parsed.messageId));
      if (!existingMessage) throw new Error('duplicate_message_missing');

      if (createdThread) {
        await tx.delete(inboxThreads).where(eq(inboxThreads.id, tid));
      }

      if (existingMessage.siteId !== siteId) {
        return {
          threadId: tid,
          messageId: existingMessage.id,
          isDup: true,
          crossSiteConflict: true,
        };
      }
      return {
        threadId: existingMessage.threadId,
        messageId: existingMessage.id,
        isDup: true,
        crossSiteConflict: false,
      };
    }

    return {
      threadId: tid,
      messageId: insertedMessage[0].id,
      isDup: false,
      crossSiteConflict: false,
    };
  });

  if ('skippedReason' in result && result.skippedReason) {
    return { skipped: true, reason: result.skippedReason };
  }

  if (result.crossSiteConflict) {
    console.error(
      `[inbox] cross-site Message-ID conflict site=${siteId} messageId=${parsed.messageId}`,
    );
    return { skipped: true, reason: 'cross_site_message_id_conflict' };
  }

  if (!result.isDup && parsed.attachments.length > 0) {
    const updated: InboxAttachment[] = [];
    for (let i = 0; i < parsed.attachments.length; i++) {
      const { _content, ...stored } = parsed.attachments[i];
      // Records already marked by the inbound seam (provider fetch failed,
      // oversized by policy) carry no usable bytes — persist the marker as
      // is instead of uploading an empty object.
      if (stored.attachment_error) {
        updated.push({ ...stored, storage_key: null, sha256: null });
        continue;
      }
      try {
        const { storageKey, sha256, size } = await putAttachment({
          siteId,
          messageId: result.messageId,
          idx: i,
          filename: stored.filename ?? `attachment-${i}`,
          contentType: stored.content_type ?? 'application/octet-stream',
          body: _content,
        });
        updated.push({ ...stored, storage_key: storageKey, sha256, size, attachment_error: null });
      } catch (err) {
        console.error(
          `[inbox] r2 put failed site=${siteId} msg=${result.messageId} idx=${i} keyPrefix=inbox/${siteId}/${result.messageId}/:`,
          err,
        );
        updated.push({
          ...stored,
          storage_key: null,
          sha256: null,
          attachment_error: 'upload_failed',
        });
      }
    }
    await db
      .update(inboxMessages)
      .set({ attachmentsJson: updated })
      .where(eq(inboxMessages.id, result.messageId));
  }

  if (!result.isDup) {
    if (uniqueVerifiedPlacement && !senderBlocked && !shieldBlocksInbound && !autoResponder) {
      try {
        const targetPlacement = uniqueVerifiedPlacement;
        const signal = detectAuthorityInboundSignal({
          fromEmail,
          subject,
          bodyText: parsed.text,
          bodyHtml: parsed.html,
          sourceDomain: targetPlacement.sourceDomain,
          isStripeReceipt: inboundIsStripeReceipt,
        });
        if (signal.event === 'verification') {
          await applyInboundPlacementTransition(db, {
            siteId,
            orgId: siteOrgId,
            placementId: targetPlacement.id,
            inboxThreadId: result.threadId,
            nextStatus: 'needs_verification',
            appendNote: `Verification email received in thread #${result.threadId}`,
          });
        } else if (signal.event === 'rejection') {
          await applyInboundPlacementTransition(db, {
            siteId,
            orgId: siteOrgId,
            placementId: targetPlacement.id,
            inboxThreadId: result.threadId,
            nextStatus: 'rejected',
            appendNote: `Rejected via email (thread #${result.threadId})`,
          });
        } else if (signal.event === 'approval') {
          await applyInboundPlacementTransition(db, {
            siteId,
            orgId: siteOrgId,
            placementId: targetPlacement.id,
            inboxThreadId: result.threadId,
            candidateListingUrl: signal.listingUrl,
            appendNote: `Approval email received (thread #${result.threadId})`,
          });
          if (siteOrgId) {
            void verifySiteAuthorityPlacementsLiveWithDb(db, siteOrgId, siteId, {
              placementIds: [targetPlacement.id],
            }).catch((err: unknown) => {
              console.warn(
                `[inbox] async authority live verify failed site=${siteId} placement=${targetPlacement.id}: ${(err as Error).message}`,
              );
            });
          }
        } else if (signal.event === 'stripe_receipt') {
          await applyInboundPlacementTransition(db, {
            siteId,
            orgId: siteOrgId,
            placementId: targetPlacement.id,
            inboxThreadId: result.threadId,
            costCentsIfUnset: targetPlacement.costCents == null ? signal.amountCents : null,
            appendNote:
              targetPlacement.costCents == null && signal.amountCents != null
                ? `Stripe receipt $${(signal.amountCents / 100).toFixed(2)} (thread #${result.threadId})`
                : null,
          });
        } else {
          await applyInboundPlacementTransition(db, {
            siteId,
            orgId: siteOrgId,
            placementId: targetPlacement.id,
            inboxThreadId: result.threadId,
          });
        }
      } catch (err) {
        console.warn(
          `[inbox] authority placement auto-sync failed site=${siteId} thread=${result.threadId}: ${(err as Error).message}`,
        );
      }
    }

    publish(siteId, {
      type: 'thread_new',
      siteId,
      threadId: result.threadId,
      unreadCount: await getUnreadCount(siteId),
    });

    if (suppressNotify) {
      return {
        siteId,
        threadId: result.threadId,
        messageId: result.messageId,
      };
    }

    // Body excerpt for event consumers and the Lark card. Newlines are
    // preserved so the renderer can reflow paragraphs; HTML-only mail gets
    // block-level tags converted to newlines before tags are stripped.
    const snippet = (
      parsed.text ??
      parsed.html
        ?.replace(/<\/(p|div|li|tr|thead|tbody|tfoot|h[1-6]|blockquote|ul|ol)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ') ??
      ''
    )
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/ /g, ' ')
      .slice(0, 1200);

    const notifyReceived = () =>
      emitInboxMessageReceivedNotification({
        siteId,
        threadId: result.threadId,
        messageId: result.messageId,
        fromEmail,
        fromName,
        subject,
        snippet: snippet.slice(0, 600),
      });

    await notifyReceived();

    if (!shieldVerdict.suppressAutoDraft) {
      try {
        await maybeAutoEnqueueDraftReplyJob(
          db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
          { siteId, threadId: result.threadId, triggerMessageId: result.messageId },
        );
      } catch (err) {
        console.error(
          `[inbox] auto-draft enqueue failed site=${siteId} thread=${result.threadId}: ${(err as Error).message}`,
        );
      }
    }

    if (!isTransactionalVerificationExempt) {
      try {
        await maybeEnqueueInboxDecision(db, {
          siteId,
          threadId: result.threadId,
          messageId: result.messageId,
        });
      } catch (err) {
        console.error(
          `[inbox] decision enqueue failed site=${siteId} thread=${result.threadId}: ${(err as Error).message}`,
        );
      }
    }
  }

  return { siteId, threadId: result.threadId, messageId: result.messageId };
}

// ─── Outbound reply ───────────────────────────────────────────────────

export type SendReplyResult = { messageId: number; delivery?: DeliveryAcceptance };

export async function claimDraftForReplyInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  params: {
    siteId: number;
    threadId: number;
    claimDraftId: number;
    operatorEmail: string;
    requireHumanApproval?: boolean;
    safetyFlags?: string[];
    now: Date;
  },
): Promise<void> {
  const [latestUnsent] = await tx
    .select({ id: inboxDrafts.id })
    .from(inboxDrafts)
    .where(
      and(
        eq(inboxDrafts.siteId, params.siteId),
        eq(inboxDrafts.threadId, params.threadId),
        isNull(inboxDrafts.sentAt),
        ne(inboxDrafts.approvalStatus, 'rejected'),
      ),
    )
    .orderBy(desc(inboxDrafts.createdAt), desc(inboxDrafts.id))
    .limit(1);
  if (latestUnsent && latestUnsent.id !== params.claimDraftId) {
    throw new Error('draft_superseded');
  }
  const approvalGuards = params.requireHumanApproval
    ? [
        eq(inboxDrafts.approvalStatus, 'approved'),
        isNotNull(inboxDrafts.approvedAt),
        isNotNull(inboxDrafts.approvedByEmail),
        sql`btrim(${inboxDrafts.approvedByEmail}) <> ''`,
        sql`lower(btrim(${inboxDrafts.approvedByEmail})) NOT LIKE 'api-key:%'`,
        sql`lower(btrim(${inboxDrafts.approvedByEmail})) NOT LIKE 'system:%'`,
      ]
    : [];
  // Never overwrite existing human approval attribution with a machine/API-key
  // actor; only stamp approval attribution when a human session directly claims
  // an unapproved draft.
  const stampHumanApproval =
    !params.requireHumanApproval && isAttributableHumanEmail(params.operatorEmail);
  const [claimed] = await tx
    .update(inboxDrafts)
    .set({
      sentAt: params.now,
      approvalStatus: 'sent',
      ...(stampHumanApproval
        ? {
            approvedByEmail: params.operatorEmail.trim(),
            approvedAt: params.now,
          }
        : {}),
      ...(params.safetyFlags ? { safetyFlagsJson: params.safetyFlags } : {}),
    })
    .where(
      and(
        eq(inboxDrafts.id, params.claimDraftId),
        eq(inboxDrafts.siteId, params.siteId),
        eq(inboxDrafts.threadId, params.threadId),
        isNull(inboxDrafts.sentAt),
        ne(inboxDrafts.approvalStatus, 'rejected'),
        ...approvalGuards,
      ),
    )
    .returning({ id: inboxDrafts.id });
  if (!claimed) {
    const [existing] = await tx
      .select({
        approvalStatus: inboxDrafts.approvalStatus,
        sentAt: inboxDrafts.sentAt,
        approvedAt: inboxDrafts.approvedAt,
        approvedByEmail: inboxDrafts.approvedByEmail,
      })
      .from(inboxDrafts)
      .where(
        and(
          eq(inboxDrafts.id, params.claimDraftId),
          eq(inboxDrafts.siteId, params.siteId),
          eq(inboxDrafts.threadId, params.threadId),
        ),
      )
      .limit(1);
    if (existing?.approvalStatus === 'rejected') {
      throw new Error('draft_rejected');
    }
    if (
      params.requireHumanApproval &&
      existing &&
      existing.sentAt == null &&
      !isHumanApprovedDraft(existing)
    ) {
      throw new Error('draft_approval_required');
    }
    throw new Error('draft_already_sent');
  }
  await tx
    .update(inboxDrafts)
    .set({ sentAt: params.now, approvalStatus: 'sent' })
    .where(
      and(
        eq(inboxDrafts.siteId, params.siteId),
        eq(inboxDrafts.threadId, params.threadId),
        isNull(inboxDrafts.sentAt),
        ne(inboxDrafts.approvalStatus, 'rejected'),
        sql`(${inboxDrafts.createdAt} < (SELECT d.created_at FROM inbox_drafts d WHERE d.id = ${claimed.id}) OR (${inboxDrafts.createdAt} = (SELECT d.created_at FROM inbox_drafts d WHERE d.id = ${claimed.id}) AND ${inboxDrafts.id} <= ${claimed.id}))`,
      ),
    );
}

async function verifyLatestInboundBeforeClaimInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  threadId: number,
  requireLatestMessageId: number,
): Promise<void> {
  const lockedRows = (await tx.execute(
    sql`SELECT id, status FROM inbox_threads WHERE id = ${threadId} FOR UPDATE`,
  )) as unknown as Array<{ id: number; status: string }>;
  if (lockedRows[0]?.status !== 'open') {
    throw new Error('thread_not_open');
  }
  const [latestMsg] = await tx
    .select({ id: inboxMessages.id })
    .from(inboxMessages)
    .where(eq(inboxMessages.threadId, threadId))
    .orderBy(desc(inboxMessages.id))
    .limit(1);
  if (latestMsg && latestMsg.id !== requireLatestMessageId) {
    throw new Error('thread_advanced');
  }
}

export async function sendReply(
  siteId: number | string,
  threadId: number | string,
  {
    body,
    bodyHtml,
    replyAll,
    operatorEmail,
    attachments,
    deliveryOrgId,
    deliveryRequestRecordId,
    deliveryDedupeKey,
    claimDraftId,
    requireHumanApproval,
    requireLatestMessageId,
    isAutoReply,
  }: {
    body: string;
    // Optional HTML part (S8b / KEH-141): text + html -> multipart/alternative.
    // Absent -> the outbound payload is byte-identical to the text-only path.
    bodyHtml?: string;
    replyAll?: boolean;
    operatorEmail: string;
    attachments?: Array<{ filename: string; contentType: string; content: Buffer }>;
    // Present only for the durable 202 path. The org is resolved from the
    // authenticated request and stamped server-side, never accepted from JSON.
    deliveryOrgId?: string;
    // The request reservation id deterministically derives the delivery UID.
    // If the process crashes after acceptance but before the outer request
    // record is marked done, a stale reclaim finds and replays this resource
    // instead of creating a second message/delivery.
    deliveryRequestRecordId?: number;
    // Internal durable callers outside the HTTP idempotency table use a
    // namespaced stable key (for example an agent action id). Never derive it
    // from LLM-controlled payload data.
    deliveryDedupeKey?: string;
    // Durable draft promotion claims sent_at inside the same transaction as
    // message + delivery acceptance. Never use this on the synchronous path.
    claimDraftId?: number;
    // Enforces server-side human approval inside the atomic draft claim tx and
    // preserves the approving human's attribution (used by API-key callers).
    requireHumanApproval?: boolean;
    // When auto-sending from inbound triage, require the triggering inbound
    // message to still be the latest message on the thread while holding the
    // FOR UPDATE lock.
    requireLatestMessageId?: number;
    isAutoReply?: boolean;
  },
): Promise<SendReplyResult> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  if (!body || !body.trim()) throw new Error('reply body is empty');
  if (!operatorEmail) throw new Error('operator identity missing');
  if (claimDraftId !== undefined && !deliveryOrgId) {
    throw new Error('draft_claim_requires_async_delivery');
  }
  if (deliveryRequestRecordId !== undefined && deliveryDedupeKey !== undefined) {
    throw new Error('multiple_delivery_dedupe_keys');
  }

  if (deliveryRequestRecordId !== undefined) {
    const replay = await findAcceptedInboxDeliveryForRequest(
      numericSiteId,
      deliveryRequestRecordId,
    );
    if (replay) {
      if (replay.threadId !== numericThreadId) throw new Error('idempotency_conflict');
      return { messageId: replay.messageId, delivery: replay.delivery };
    }
  }
  if (deliveryDedupeKey !== undefined) {
    if (!deliveryDedupeKey || deliveryDedupeKey.length > 200) {
      throw new Error('invalid_delivery_dedupe_key');
    }
    const replay = await findAcceptedDelivery(
      numericSiteId,
      deliveryUidForDedupeKey(deliveryDedupeKey),
    );
    if (replay) {
      if (replay.threadId !== numericThreadId) throw new Error('idempotency_conflict');
      return { messageId: replay.messageId, delivery: replay.delivery };
    }
  }
  const deliveryUid = deliveryOrgId
    ? deliveryDedupeKey !== undefined
      ? deliveryUidForDedupeKey(deliveryDedupeKey)
      : deliveryUidForRequest(deliveryRequestRecordId)
    : null;

  // Rate limit: max 5 replies / 10 min per thread. Blast-radius cap if an
  // operator laptop gets popped — not a UX guard.
  const rl = rateLimit(`inbox-reply:${numericSiteId}:${numericThreadId}`, {
    limit: 5,
    windowMs: 10 * 60 * 1000,
  });
  if (!rl.allowed) throw new Error('rate_limit_exceeded');

  const [thread] = await db
    .select()
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, numericThreadId), eq(inboxThreads.siteId, numericSiteId)));
  if (!thread) throw new Error('thread_not_found');

  const [site] = await db
    .select({
      id: sites.id,
      orgId: sites.orgId,
      name: sites.name,
      domain: sites.domain,
      cfEmailAccountId: sites.cfEmailAccountId,
      cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      cfEmailTokenCiphertextKeyId: sites.cfEmailTokenCiphertextKeyId,
    })
    .from(sites)
    .where(eq(sites.id, numericSiteId));
  if (!site) throw new Error('site_not_found');

  if (thread.channel === 'web_widget') {
    const widgetForbiddenTerms = await resolveSiteForbiddenTerms(
      db as unknown as Parameters<typeof resolveSiteForbiddenTerms>[0],
      numericSiteId,
    );
    const safety = checkInboxOutboundSafety({
      body,
      channel: 'web_widget',
      visibility: 'private',
      siteDomain: site.domain,
      forbiddenTerms: widgetForbiddenTerms,
    });
    if (!safety.ok) {
      throw new ApiError({
        code: 'outbound_safety_blocked',
        httpStatus: 422,
        message: 'Outbound widget reply blocked by safety checks.',
        detail: { safety_flags: safety.safetyFlags, details: safety.details },
      });
    }

    const validatedAttachments: ValidatedWidgetAttachment[] = [];
    if (attachments && attachments.length > 0) {
      if (attachments.length > WIDGET_MAX_ATTACHMENTS) {
        throw new ApiError({
          code: 'too_many_attachments',
          httpStatus: 413,
          message: `At most ${WIDGET_MAX_ATTACHMENTS} attachments are allowed on widget replies.`,
        });
      }
      for (const att of attachments) {
        validatedAttachments.push(
          validateWidgetAttachment({
            filename: att.filename,
            declaredMime: att.contentType,
            content: att.content,
            maxFileBytes: WIDGET_DEFAULT_MAX_ATTACHMENT_BYTES,
          }),
        );
      }
    }

    const now = new Date();
    const snippet = body.slice(0, 500);
    const supportName = site.name || 'Support';

    // Upload attachments BEFORE opening the DB transaction so failed R2 uploads
    // leave zero inserted messages and never consume pending drafts.
    const stored: Array<{
      filename: string;
      content_type: string;
      size: number;
      storage_key: string;
      disposition: 'inline' | 'attachment';
    }> = [];
    if (validatedAttachments.length > 0) {
      const uploadGroupId = crypto.randomUUID();
      try {
        for (let i = 0; i < validatedAttachments.length; i++) {
          const att = validatedAttachments[i]!;
          const storageKey = buildWidgetAttachmentUploadKey(
            numericSiteId,
            uploadGroupId,
            i,
            att.filename,
          );
          const uploaded = await putAttachment({
            siteId: numericSiteId,
            messageId: 0,
            idx: i,
            filename: att.filename,
            contentType: att.contentType,
            body: att.content,
            keyOverride: storageKey,
          });
          stored.push({
            filename: att.filename,
            content_type: att.contentType,
            size: uploaded.size,
            storage_key: uploaded.storageKey,
            disposition: att.contentType.startsWith('image/') ? 'inline' : 'attachment',
          });
        }
      } catch (err) {
        for (const rec of stored) {
          await deleteObject(rec.storage_key).catch(() => {});
        }
        throw err;
      }
    }

    let insertedId: number;
    try {
      insertedId = await db.transaction(async (tx) => {
        if (requireLatestMessageId !== undefined) {
          await verifyLatestInboundBeforeClaimInTx(tx, numericThreadId, requireLatestMessageId);
        } else {
          await tx.execute(
            sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`,
          );
        }
        if (claimDraftId !== undefined) {
          await claimDraftForReplyInTx(tx, {
            siteId: numericSiteId,
            threadId: numericThreadId,
            claimDraftId,
            operatorEmail,
            requireHumanApproval,
            safetyFlags: safety.safetyFlags,
            now,
          });
        } else {
          await tx
            .update(inboxDrafts)
            .set({ sentAt: now, approvalStatus: 'sent' })
            .where(
              and(
                eq(inboxDrafts.siteId, numericSiteId),
                eq(inboxDrafts.threadId, numericThreadId),
                isNull(inboxDrafts.sentAt),
                ne(inboxDrafts.approvalStatus, 'rejected'),
                lte(inboxDrafts.createdAt, now),
              ),
            );
        }
        const [inserted] = await tx
          .insert(inboxMessages)
          .values({
            threadId: numericThreadId,
            siteId: numericSiteId,
            externalId: `ww:out:${crypto.randomUUID()}`,
            direction: 'outbound',
            fromEmail: null,
            fromName: supportName,
            senderHandle: supportName,
            toEmailsJson: [],
            ccEmailsJson: [],
            subject: thread.subject,
            snippet,
            bodyText: body,
            bodyHtml: null,
            attachmentsJson: stored.length > 0 ? stored : null,
            channelMetaJson: {
              channel: 'web_widget',
              ...(isAutoReply ? { auto_reply: true } : {}),
            },
            receivedAt: now,
            sentByEmail: operatorEmail,
          })
          .returning({ id: inboxMessages.id });

        await tx
          .update(inboxThreads)
          .set({
            lastMessageAt: now,
            unreadForOps: false,
            status: 'waiting',
            snoozedUntil: null,
          })
          .where(eq(inboxThreads.id, numericThreadId));

        return inserted.id;
      });
    } catch (err) {
      for (const rec of stored) {
        await deleteObject(rec.storage_key).catch(() => {});
      }
      throw err;
    }

    await markMailThreadTasksDone(site.orgId ?? '', numericSiteId, numericThreadId, now, now);

    publish(numericSiteId, {
      type: 'thread_reply_sent',
      siteId: numericSiteId,
      threadId: numericThreadId,
      unreadCount: await getUnreadCount(numericSiteId),
    });

    if (thread.externalUserId) {
      publishWidgetEvent(numericSiteId, thread.externalUserId, {
        type: 'message_new',
        threadId: numericThreadId,
        messageId: insertedId,
        direction: 'outbound',
        status: 'waiting',
      });
    }

    // Non-fatal offline email fallback for guest web_widget threads.
    // White-label sites (theme.hideBranding === true) skip platform:arcops_resend
    // so @arcops.cc is never leaked in a From: header.
    try {
      await sendOfflineGuestReplyEmail(
        {
          thread: {
            id: numericThreadId,
            siteId: numericSiteId,
            channel: thread.channel,
            subject: thread.subject,
            externalUserId: thread.externalUserId,
            externalSenderHandle: thread.externalSenderHandle,
            channelContextJson: (thread.channelContextJson ?? null) as InboxChannelContext | null,
          },
          messageId: insertedId,
          replyBody: body,
          siteName: supportName,
          siteDomain: site.domain,
        },
        {
          hasSubscribersFn: hasActiveWidgetSubscribers,
          loadWidgetThemeFn: async (sid) => {
            const [row] = await db
              .select({ themeJson: siteWebWidgets.themeJson })
              .from(siteWebWidgets)
              .where(eq(siteWebWidgets.siteId, sid))
              .limit(1);
            return (row?.themeJson ?? {}) as WebWidgetTheme;
          },
          resolveOutboundChannelFn: async (sid) => {
            const integration = await resolveEmailSendIntegration(sid);
            if (integration) return integration;
            if (site.cfEmailAccountId && site.cfEmailTokenEncrypted) {
              const credentials = legacyCloudflareEmailCreds(site);
              return {
                provider: new CloudflareEmailProvider(credentials),
                address: null,
                bindingKey: legacyCloudflareEmailBinding(credentials),
              };
            }
            const platformResendKey = process.env.RESEND_API_KEY?.trim();
            if (process.env.EMAIL_INTEGRATION_V2_ENABLED !== '0' && platformResendKey) {
              const defaultAddr = defaultArcopsMailboxAddress(site.domain ?? '', sid);
              return {
                provider: new ResendEmailProvider({
                  apiKey: platformResendKey,
                  signingSecret: 'platform-arcops-default',
                  fromDomain: getDefaultMailboxDomain(),
                }),
                address: defaultAddr,
                bindingKey: `platform:arcops_resend:${defaultAddr}`,
              };
            }
            return null;
          },
          resolveInboundSupportAddressFn: async (sid) => {
            const [addr] = await db
              .select({ address: emailReceiveAddresses.address })
              .from(emailReceiveAddresses)
              .innerJoin(
                emailSiteChannels,
                and(
                  eq(emailSiteChannels.id, emailReceiveAddresses.channelId),
                  eq(emailSiteChannels.orgId, emailReceiveAddresses.orgId),
                  eq(emailSiteChannels.siteId, emailReceiveAddresses.siteId),
                ),
              )
              .innerJoin(
                emailProviderConnections,
                and(
                  eq(emailProviderConnections.id, emailSiteChannels.connectionId),
                  eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
                ),
              )
              .where(
                and(
                  eq(emailReceiveAddresses.siteId, sid),
                  eq(emailReceiveAddresses.status, 'active'),
                  eq(emailReceiveAddresses.desiredEnabled, true),
                  eq(emailSiteChannels.direction, 'receive'),
                  eq(emailSiteChannels.status, 'active'),
                  eq(emailProviderConnections.status, 'active'),
                ),
              )
              .orderBy(sql`${emailReceiveAddresses.isPrimary} DESC`, emailReceiveAddresses.id)
              .limit(1);
            return addr?.address ?? null;
          },
        },
      );
    } catch (err) {
      console.error(
        `[widget] offline guest email fallback failed site=${numericSiteId} thread=${numericThreadId}:`,
        err,
      );
    }

    return { messageId: insertedId };
  }

  if (thread.channel === 'discord') {
    const dcCtx = (thread.channelContextJson ?? null) as InboxChannelContext | null;
    const targetChannelId = dcCtx?.thread_id ?? dcCtx?.channel_id ?? null;
    const targetBotId = dcCtx?.bot_id ?? null;

    const [bot] = targetBotId
      ? await db
          .select()
          .from(discordBots)
          .where(and(eq(discordBots.id, targetBotId), eq(discordBots.siteId, numericSiteId)))
          .limit(1)
      : await db
          .select()
          .from(discordBots)
          .where(and(eq(discordBots.siteId, numericSiteId), eq(discordBots.status, 'active')))
          .orderBy(desc(discordBots.id))
          .limit(1);

    const siteForbiddenTerms = await resolveSiteForbiddenTerms(
      db as unknown as Parameters<typeof resolveSiteForbiddenTerms>[0],
      numericSiteId,
      bot ? asStringArray(bot.forbiddenTermsJson) : [],
    );
    const safety = checkInboxOutboundSafety({
      body,
      channel: 'discord',
      visibility: (thread.visibility as InboxVisibility) ?? 'private',
      siteDomain: site.domain,
      forbiddenTerms: siteForbiddenTerms,
    });
    if (!safety.ok) {
      throw new ApiError({
        code: 'outbound_safety_blocked',
        httpStatus: 422,
        message: 'Outbound Discord reply blocked by safety checks.',
        detail: { safety_flags: safety.safetyFlags, details: safety.details },
      });
    }
    if (attachments && attachments.length > 0) {
      throw new ApiError({
        code: 'attachments_not_supported_discord',
        httpStatus: 422,
        message: 'Attachments are not supported on Discord replies.',
      });
    }
    if (!bot) {
      throw new ApiError({
        code: 'discord_bot_not_configured',
        httpStatus: 422,
        message: 'No Discord bot is linked to this thread.',
      });
    }
    if (bot.status !== 'active') {
      throw new ApiError({
        code: 'discord_bot_paused',
        httpStatus: 422,
        message: 'Discord bot is paused; activate it before sending replies.',
      });
    }
    if (!dcCtx?.guild_id || dcCtx.guild_id !== bot.guildId) {
      throw new ApiError({
        code: 'discord_guild_mismatch',
        httpStatus: 422,
        message: 'Discord thread guild does not match the linked bot guild.',
      });
    }
    if (!targetChannelId) {
      throw new ApiError({
        code: 'invalid_discord_thread',
        httpStatus: 400,
        message: 'Discord thread is missing target channel ID.',
      });
    }

    if (isAutoReply) {
      try {
        await enforceDiscordAutoReplyCap({
          db: db as unknown as Parameters<typeof enforceDiscordAutoReplyCap>[0]['db'],
          siteId: numericSiteId,
          channelId: targetChannelId,
          humanTakeoverUntil: thread.humanTakeoverUntil,
        });
      } catch (err) {
        const code =
          err instanceof Error && 'code' in err
            ? String((err as { code: string }).code)
            : 'discord_auto_reply_blocked';
        throw new ApiError({
          code,
          httpStatus: code === 'discord_human_takeover_active' ? 409 : 429,
          message: err instanceof Error ? err.message : 'Automated Discord reply blocked.',
        });
      }
    }

    const botSenderHandle = bot.botUsername ? `@${bot.botUsername.replace(/^@/, '')}` : null;
    const channelMeta = {
      dc_guild_id: dcCtx?.guild_id ?? bot.guildId,
      dc_channel_id: dcCtx?.channel_id ?? targetChannelId,
      dc_parent_channel_id: dcCtx?.parent_channel_id ?? null,
      dc_thread_id: dcCtx?.thread_id ?? null,
      ...(dcCtx?.last_inbound_message_id
        ? { reply_to_message_id: dcCtx.last_inbound_message_id }
        : {}),
      ...(isAutoReply ? { auto_reply: true } : {}),
    };

    if (deliveryOrgId) {
      const now = new Date();
      if (!deliveryUid) throw new Error('delivery_uid_missing');
      const snippet = body.slice(0, 500);
      let insertedId: number;
      try {
        insertedId = await db.transaction(async (tx) => {
          if (requireLatestMessageId !== undefined) {
            await verifyLatestInboundBeforeClaimInTx(tx, numericThreadId, requireLatestMessageId);
          } else {
            await tx.execute(
              sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`,
            );
          }
          if (claimDraftId !== undefined) {
            await claimDraftForReplyInTx(tx, {
              siteId: numericSiteId,
              threadId: numericThreadId,
              claimDraftId,
              operatorEmail,
              requireHumanApproval,
              safetyFlags: safety.safetyFlags,
              now,
            });
          }
          const [inserted] = await tx
            .insert(inboxMessages)
            .values({
              threadId: numericThreadId,
              siteId: numericSiteId,
              externalId: null,
              direction: 'outbound',
              fromEmail: null,
              fromName: botSenderHandle ?? 'Support Bot',
              senderHandle: botSenderHandle,
              toEmailsJson: null,
              ccEmailsJson: [],
              subject: thread.subject,
              snippet,
              bodyText: body,
              bodyHtml: null,
              channelMetaJson: channelMeta,
              receivedAt: now,
              sentByEmail: operatorEmail,
            })
            .returning({ id: inboxMessages.id });

          await tx.insert(inboxOutboundDeliveries).values({
            deliveryUid,
            orgId: deliveryOrgId,
            siteId: numericSiteId,
            threadId: numericThreadId,
            messageId: inserted.id,
            provider: 'discord',
            providerBindingKey: formatDiscordBotBindingKey(bot.id, bot.botUid),
            headersJson: isAutoReply ? { 'x-arcops-reply-source': 'agent_daemon' } : {},
            acceptedByEmail: operatorEmail,
            acceptedAt: now,
            availableAt: now,
            createdAt: now,
            updatedAt: now,
          });

          await tx
            .update(inboxThreads)
            .set({
              lastMessageAt: now,
              unreadForOps: false,
              status: 'waiting',
              snoozedUntil: null,
            })
            .where(eq(inboxThreads.id, numericThreadId));
          return inserted.id;
        });
      } catch (err) {
        const replay = deliveryUid ? await findAcceptedDelivery(numericSiteId, deliveryUid) : null;
        if (replay && replay.threadId === numericThreadId) {
          return { messageId: replay.messageId, delivery: replay.delivery };
        }
        throw err;
      }

      publish(numericSiteId, {
        type: 'delivery_updated',
        siteId: numericSiteId,
        threadId: numericThreadId,
        messageId: insertedId,
        status: 'queued',
        unreadCount: await getUnreadCount(numericSiteId),
      });
      return {
        messageId: insertedId,
        delivery: { uid: deliveryUid, status: 'queued', acceptedAt: now.toISOString() },
      };
    }

    const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) {
      throw new ApiError({
        code: 'discord_token_decrypt_failed',
        httpStatus: 503,
        message: 'Discord bot token could not be decrypted.',
      });
    }

    const sendStartedAt = new Date();
    let sendChannelId = targetChannelId;
    let replyToMessageId: string | null = dcCtx?.last_inbound_message_id ?? null;
    let nextThreadUpdate: {
      conversationKey: string;
      channelContextJson: InboxChannelContext;
    } | null = null;

    if (
      thread.visibility === 'public_group' &&
      dcCtx?.is_thread !== true &&
      bot.autoThreadOnReply &&
      dcCtx?.channel_id &&
      dcCtx?.last_inbound_message_id
    ) {
      try {
        const createdThread = await createThreadFromMessage(
          token,
          dcCtx.channel_id,
          dcCtx.last_inbound_message_id,
          { name: sanitizeDiscordThreadName(thread.subject || body || 'Support Thread') },
        );
        sendChannelId = createdThread.id;
        replyToMessageId = null;
        nextThreadUpdate = {
          conversationKey: `dc:thread:${createdThread.id}`,
          channelContextJson: {
            ...dcCtx,
            parent_channel_id: dcCtx.channel_id,
            thread_id: createdThread.id,
            is_thread: true,
          },
        };
      } catch (err) {
        if (
          !(err instanceof DiscordApiError && (err.errorCode === 160004 || err.errorCode === 50013))
        ) {
          const mapped = mapDiscordSendError(err);
          throw new ApiError({
            code: mapped.code,
            httpStatus: mapped.code === 'discord_rate_limited' ? 429 : 502,
            message: mapped.message,
          });
        }
      }
    }

    const sentDc = await sendChannelMessage(token, sendChannelId, {
      content: body,
      replyToMessageId,
    }).catch((err) => {
      const mapped = mapDiscordSendError(err);
      throw new ApiError({
        code: mapped.code,
        httpStatus: mapped.code === 'discord_rate_limited' ? 429 : 502,
        message: mapped.message,
      });
    });
    const lastSentId = sentDc[sentDc.length - 1]?.id ?? '0';
    const providerMessageId = `dc:${bot.botUid}:${sendChannelId}:${lastSentId}`;

    const now = new Date();
    const snippet = body.slice(0, 500);
    const insertedId = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`);
      await tx
        .update(inboxDrafts)
        .set({ sentAt: now, approvalStatus: 'sent' })
        .where(
          and(
            eq(inboxDrafts.siteId, numericSiteId),
            eq(inboxDrafts.threadId, numericThreadId),
            isNull(inboxDrafts.sentAt),
            ne(inboxDrafts.approvalStatus, 'rejected'),
            lte(inboxDrafts.createdAt, sendStartedAt),
          ),
        );
      const [inserted] = await tx
        .insert(inboxMessages)
        .values({
          threadId: numericThreadId,
          siteId: numericSiteId,
          externalId: providerMessageId,
          direction: 'outbound',
          fromEmail: null,
          fromName: botSenderHandle ?? 'Support Bot',
          senderHandle: botSenderHandle,
          toEmailsJson: null,
          ccEmailsJson: [],
          subject: thread.subject,
          snippet,
          bodyText: body,
          bodyHtml: null,
          channelMetaJson: channelMeta,
          receivedAt: sendStartedAt,
          sentByEmail: operatorEmail,
        })
        .returning({ id: inboxMessages.id });

      await tx
        .update(inboxThreads)
        .set({
          lastMessageAt: now,
          unreadForOps: false,
          status: 'waiting',
          snoozedUntil: null,
          ...(nextThreadUpdate ?? {}),
        })
        .where(eq(inboxThreads.id, numericThreadId));
      return inserted.id;
    });

    await markMailThreadTasksDone(
      site.orgId ?? '',
      numericSiteId,
      numericThreadId,
      now,
      sendStartedAt,
    );

    publish(numericSiteId, {
      type: 'thread_reply_sent',
      siteId: numericSiteId,
      threadId: numericThreadId,
      unreadCount: await getUnreadCount(numericSiteId),
    });
    return { messageId: insertedId };
  }

  if (thread.channel === 'telegram') {
    const [bot] = thread.tgBotId
      ? await db
          .select()
          .from(telegramBots)
          .where(and(eq(telegramBots.id, thread.tgBotId), eq(telegramBots.siteId, numericSiteId)))
          .limit(1)
      : await db
          .select()
          .from(telegramBots)
          .where(and(eq(telegramBots.siteId, numericSiteId), eq(telegramBots.status, 'active')))
          .orderBy(desc(telegramBots.id))
          .limit(1);

    const tgSafetyCtx = await resolveTelegramThreadSafetyContext(db, {
      siteId: numericSiteId,
      threadId: numericThreadId,
      tgBotId: thread.tgBotId ?? null,
      tgUsername: thread.tgUsername ?? null,
    });

    const siteForbiddenTerms = await resolveSiteForbiddenTerms(
      db as unknown as Parameters<typeof resolveSiteForbiddenTerms>[0],
      numericSiteId,
      bot ? asStringArray(bot.forbiddenTermsJson) : tgSafetyCtx.forbiddenTerms,
    );
    const safety = checkInboxOutboundSafety({
      body,
      channel: 'telegram',
      visibility: (thread.visibility as InboxVisibility) ?? 'private',
      siteDomain: site.domain,
      tgUsername: thread.tgUsername,
      allowedTgHandles: tgSafetyCtx.allowedTgHandles,
      forbiddenTerms: siteForbiddenTerms,
    });
    if (!safety.ok) {
      throw new ApiError({
        code: 'outbound_safety_blocked',
        httpStatus: 422,
        message: 'Outbound Telegram reply blocked by safety checks.',
        detail: { safety_flags: safety.safetyFlags, details: safety.details },
      });
    }
    if (attachments && attachments.length > 0) {
      throw new ApiError({
        code: 'attachments_not_supported_telegram',
        httpStatus: 422,
        message: 'Attachments are not supported on Telegram replies.',
      });
    }
    if (!bot) {
      throw new ApiError({
        code: 'telegram_bot_not_configured',
        httpStatus: 422,
        message: 'No Telegram bot is linked to this thread.',
      });
    }
    if (bot.status !== 'active') {
      throw new ApiError({
        code: 'telegram_bot_paused',
        httpStatus: 422,
        message: 'Telegram bot is paused; activate it before sending replies.',
      });
    }
    if (thread.tgChatId === null) {
      throw new ApiError({
        code: 'invalid_telegram_thread',
        httpStatus: 400,
        message: 'Telegram thread is missing target chat ID.',
      });
    }

    if (isAutoReply) {
      try {
        await enforceTelegramAutoReplyCap({
          db: db as unknown as Parameters<typeof enforceTelegramAutoReplyCap>[0]['db'],
          siteId: numericSiteId,
          tgChatId: thread.tgChatId,
          tgTopicId: thread.tgTopicId,
          humanTakeoverUntil: thread.humanTakeoverUntil,
        });
      } catch (err) {
        const code =
          err instanceof Error && 'code' in err
            ? String((err as { code: string }).code)
            : 'telegram_auto_reply_blocked';
        throw new ApiError({
          code,
          httpStatus: code === 'telegram_human_takeover_active' ? 409 : 429,
          message: err instanceof Error ? err.message : 'Automated Telegram reply blocked.',
        });
      }
    }

    const botSenderHandle = bot.botUsername ? `@${bot.botUsername.replace(/^@/, '')}` : null;
    const channelMeta = {
      tg_chat_id: thread.tgChatId,
      tg_topic_id: thread.tgTopicId,
      ...(thread.lastInboundTgMessageId !== null
        ? { reply_to_message_id: thread.lastInboundTgMessageId }
        : {}),
      ...(isAutoReply ? { auto_reply: true } : {}),
    };

    if (deliveryOrgId) {
      const now = new Date();
      if (!deliveryUid) throw new Error('delivery_uid_missing');
      const snippet = body.slice(0, 500);
      let insertedId: number;
      try {
        insertedId = await db.transaction(async (tx) => {
          if (requireLatestMessageId !== undefined) {
            await verifyLatestInboundBeforeClaimInTx(tx, numericThreadId, requireLatestMessageId);
          } else {
            await tx.execute(
              sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`,
            );
          }
          if (claimDraftId !== undefined) {
            await claimDraftForReplyInTx(tx, {
              siteId: numericSiteId,
              threadId: numericThreadId,
              claimDraftId,
              operatorEmail,
              requireHumanApproval,
              safetyFlags: safety.safetyFlags,
              now,
            });
          }
          const [inserted] = await tx
            .insert(inboxMessages)
            .values({
              threadId: numericThreadId,
              siteId: numericSiteId,
              externalId: null,
              direction: 'outbound',
              fromEmail: null,
              fromName: botSenderHandle ?? 'Support Bot',
              senderHandle: botSenderHandle,
              toEmailsJson: null,
              ccEmailsJson: [],
              subject: thread.subject,
              snippet,
              bodyText: body,
              bodyHtml: null,
              channelMetaJson: channelMeta,
              receivedAt: now,
              sentByEmail: operatorEmail,
            })
            .returning({ id: inboxMessages.id });

          await tx.insert(inboxOutboundDeliveries).values({
            deliveryUid,
            orgId: deliveryOrgId,
            siteId: numericSiteId,
            threadId: numericThreadId,
            messageId: inserted.id,
            provider: 'telegram',
            providerBindingKey: formatTelegramBotBindingKey(bot.id, bot.botUid),
            headersJson: isAutoReply ? { 'x-arcops-reply-source': 'agent_daemon' } : {},
            acceptedByEmail: operatorEmail,
            acceptedAt: now,
            availableAt: now,
            createdAt: now,
            updatedAt: now,
          });

          await tx
            .update(inboxThreads)
            .set({
              lastMessageAt: now,
              unreadForOps: false,
              status: 'waiting',
              snoozedUntil: null,
            })
            .where(eq(inboxThreads.id, numericThreadId));
          return inserted.id;
        });
      } catch (err) {
        const replay = deliveryUid ? await findAcceptedDelivery(numericSiteId, deliveryUid) : null;
        if (replay && replay.threadId === numericThreadId) {
          return { messageId: replay.messageId, delivery: replay.delivery };
        }
        throw err;
      }

      publish(numericSiteId, {
        type: 'delivery_updated',
        siteId: numericSiteId,
        threadId: numericThreadId,
        messageId: insertedId,
        status: 'queued',
        unreadCount: await getUnreadCount(numericSiteId),
      });
      return {
        messageId: insertedId,
        delivery: { uid: deliveryUid, status: 'queued', acceptedAt: now.toISOString() },
      };
    }

    const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) {
      throw new ApiError({
        code: 'telegram_token_decrypt_failed',
        httpStatus: 503,
        message: 'Telegram bot token could not be decrypted.',
      });
    }

    const sendStartedAt = new Date();
    const sentTg = await sendTelegramReplyDirect({
      token,
      botUid: bot.botUid,
      chatId: thread.tgChatId,
      topicId: thread.tgTopicId,
      replyToMessageId: thread.lastInboundTgMessageId,
      text: body,
    }).catch((err) => {
      const code =
        err instanceof Error && 'code' in err
          ? String((err as { code: string }).code)
          : 'telegram_send_failed';
      throw new ApiError({
        code,
        httpStatus: code === 'telegram_rate_limited' ? 429 : 502,
        message: err instanceof Error ? err.message : 'Telegram send failed.',
      });
    });

    const now = new Date();
    const snippet = body.slice(0, 500);
    const insertedId = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`);
      await tx
        .update(inboxDrafts)
        .set({ sentAt: now, approvalStatus: 'sent' })
        .where(
          and(
            eq(inboxDrafts.siteId, numericSiteId),
            eq(inboxDrafts.threadId, numericThreadId),
            isNull(inboxDrafts.sentAt),
            ne(inboxDrafts.approvalStatus, 'rejected'),
            lte(inboxDrafts.createdAt, sendStartedAt),
          ),
        );
      const [inserted] = await tx
        .insert(inboxMessages)
        .values({
          threadId: numericThreadId,
          siteId: numericSiteId,
          externalId: sentTg.providerMessageId,
          direction: 'outbound',
          fromEmail: null,
          fromName: botSenderHandle ?? 'Support Bot',
          senderHandle: botSenderHandle,
          toEmailsJson: null,
          ccEmailsJson: [],
          subject: thread.subject,
          snippet,
          bodyText: body,
          bodyHtml: null,
          channelMetaJson: channelMeta,
          receivedAt: sendStartedAt,
          sentByEmail: operatorEmail,
        })
        .returning({ id: inboxMessages.id });

      await tx
        .update(inboxThreads)
        .set({
          lastMessageAt: now,
          unreadForOps: false,
          status: 'waiting',
          snoozedUntil: null,
        })
        .where(eq(inboxThreads.id, numericThreadId));

      return inserted.id;
    });

    publish(numericSiteId, {
      type: 'thread_reply_sent',
      siteId: numericSiteId,
      threadId: numericThreadId,
      unreadCount: await getUnreadCount(numericSiteId),
    });

    return { messageId: insertedId };
  }

  const emailForbiddenTerms = await resolveSiteForbiddenTerms(
    db as unknown as Parameters<typeof resolveSiteForbiddenTerms>[0],
    numericSiteId,
  );
  const emailSafety = checkInboxOutboundSafety({
    body,
    channel: 'email',
    visibility: 'private',
    siteDomain: site.domain,
    forbiddenTerms: emailForbiddenTerms,
  });
  const htmlEmailSafety = bodyHtml
    ? checkInboxOutboundSafety({
        body: htmlToSafetyScanText(bodyHtml),
        channel: 'email',
        visibility: 'private',
        siteDomain: site.domain,
        forbiddenTerms: emailForbiddenTerms,
      })
    : null;
  if (!emailSafety.ok || (htmlEmailSafety && !htmlEmailSafety.ok)) {
    const combinedFlags = Array.from(
      new Set([...emailSafety.safetyFlags, ...(htmlEmailSafety?.safetyFlags ?? [])]),
    );
    const combinedDetails = [...emailSafety.details, ...(htmlEmailSafety?.details ?? [])];
    throw new ApiError({
      code: 'outbound_safety_blocked',
      httpStatus: 422,
      message: 'Outbound email reply blocked by safety checks.',
      detail: { safety_flags: combinedFlags, details: combinedDetails },
    });
  }

  // Provider resolution (S8b/S2E): active site_integrations email row wins;
  // no row -> owner-bound legacy per-site columns only.
  const outboundChannel = await resolveOutboundChannel(numericSiteId, site);
  const provider = outboundChannel.provider;

  // From-address: mirror the address the customer originally wrote to.
  // Look at the last inbound message's to/cc list and pick the first
  // address on our domain. Fall back to support@<domain> if we can't
  // find a match (e.g. thread created manually or data is missing).
  const fromDomain = site.domain;
  const [lastInboundForFrom] = await db
    .select({
      toEmailsJson: inboxMessages.toEmailsJson,
      ccEmailsJson: inboxMessages.ccEmailsJson,
    })
    .from(inboxMessages)
    .where(and(eq(inboxMessages.threadId, numericThreadId), eq(inboxMessages.direction, 'inbound')))
    .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
    .limit(1);

  const v2SendAddress = outboundChannel.address;
  let fromAddress = v2SendAddress ?? `support@${fromDomain}`;
  if (!v2SendAddress && lastInboundForFrom) {
    const allTo = [
      ...asStringArray(lastInboundForFrom.toEmailsJson),
      ...asStringArray(lastInboundForFrom.ccEmailsJson),
    ];
    const ourAddr = allTo.find((e) => e.toLowerCase().endsWith('@' + fromDomain.toLowerCase()));
    if (ourAddr) fromAddress = ourAddr.toLowerCase();
  }

  // Recipients: last inbound participants minus our own support address.
  // If there's no inbound row yet (shouldn't happen — UI only offers
  // reply on a loaded thread) we fall back to the thread participant set.
  const [lastInbound] = await db
    .select({
      fromEmail: inboxMessages.fromEmail,
      externalId: inboxMessages.externalId,
      toEmailsJson: inboxMessages.toEmailsJson,
      ccEmailsJson: inboxMessages.ccEmailsJson,
    })
    .from(inboxMessages)
    .where(and(eq(inboxMessages.threadId, numericThreadId), eq(inboxMessages.direction, 'inbound')))
    .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
    .limit(1);

  const participants = asStringArray(thread.participantEmailsJson);
  const candidateRecipients = lastInbound
    ? lastInbound.fromEmail
      ? [lastInbound.fromEmail]
      : []
    : participants;
  const recipients = candidateRecipients.filter(
    (e) =>
      e.toLowerCase() !== fromAddress.toLowerCase() &&
      !e.toLowerCase().endsWith(`@${fromDomain.toLowerCase()}`),
  );
  if (recipients.length === 0) throw new Error('no_recipients');
  const recipientSet = new Set(recipients.map((email) => email.toLowerCase()));
  const replyAllCc =
    replyAll && lastInbound
      ? mergeParticipants(
          [],
          [...asStringArray(lastInbound.toEmailsJson), ...asStringArray(lastInbound.ccEmailsJson)],
        ).filter((email) => {
          const normalized = email.toLowerCase();
          return (
            normalized !== fromAddress.toLowerCase() &&
            !normalized.endsWith(`@${fromDomain.toLowerCase()}`) &&
            !recipientSet.has(normalized)
          );
        })
      : [];

  const subject = thread.subject
    ? thread.subject.toLowerCase().startsWith('re:')
      ? thread.subject
      : `Re: ${thread.subject}`
    : '(no subject)';

  // CF Email Service rejects any payload that sets `Message-ID` (returns
  // `email.sending.error.internal_server`) — it generates its own and
  // doesn't return it. We still emit In-Reply-To + References pointing at
  // the prior inbound so mail clients thread the conversation visually.
  // Only do that if the prior external_id is a valid RFC Message-ID
  // (wrapped in angle brackets); legacy Resend opaque IDs are silently
  // skipped rather than emitting a malformed header.
  const headers: Record<string, string> = {};
  if (lastInbound?.externalId && lastInbound.externalId.startsWith('<')) {
    headers['In-Reply-To'] = lastInbound.externalId;
    headers['References'] = lastInbound.externalId;
  }

  // Upload outbound attachments to R2 before sending. Uses a UUID-based key
  // so we don't need a DB row ID first (preserves the "send first, log second"
  // safety property). If CF send fails we throw; R2 objects become orphans
  // until the Phase 1.1 orphan sweep is implemented.
  const tempId = crypto.randomUUID();
  const uploadedAttachments: InboxAttachment[] = [];
  const outboundAttachments: { filename: string; content: Buffer; contentType: string }[] = [];

  if (attachments && attachments.length > 0) {
    // Guard: total base64 size must leave room for body/headers (25 MiB CF hard limit)
    const totalRaw = attachments.reduce((s, a) => s + a.content.length, 0);
    const base64Overhead = Math.ceil(totalRaw / 3) * 4;
    if (base64Overhead > 24 * 1024 * 1024) throw new Error('payload_too_large');

    for (let i = 0; i < attachments.length; i++) {
      const a = attachments[i];
      const sfn = safeFilename(a.filename, `attachment-${i}`);
      const keyOverride = `inbox/${numericSiteId}/out-${tempId}/${i}-${sfn}`;
      // Fail the whole reply if any attachment upload fails. Sending the email
      // while the local record says storage_key=null would let the customer
      // receive a file the operator can never re-download from our UI.
      const { storageKey, sha256 } = await putAttachment({
        siteId: numericSiteId,
        messageId: 0,
        idx: i,
        filename: a.filename,
        contentType: a.contentType,
        body: a.content,
        keyOverride,
      });
      uploadedAttachments.push({
        filename: a.filename,
        content_type: a.contentType,
        size: a.content.length,
        storage_key: storageKey,
        sha256,
        content_id: null,
        disposition: 'attachment',
        attachment_error: null,
      });
      outboundAttachments.push({
        filename: sfn,
        content: a.content,
        contentType: a.contentType,
      });
    }
  }

  const outboundEmail = {
    from: fromAddress,
    to: recipients,
    ...(replyAllCc.length > 0 ? { cc: replyAllCc } : {}),
    subject,
    text: body,
    ...(bodyHtml !== undefined ? { html: bodyHtml } : {}),
    headers,
    ...(outboundAttachments.length > 0 ? { attachments: outboundAttachments } : {}),
  };
  if (provider.provider === 'cloudflare_email') assertCloudflareEmailSize(outboundEmail);

  if (deliveryOrgId) {
    const now = new Date();
    if (!deliveryUid) throw new Error('delivery_uid_missing');
    const snippet = body.slice(0, 500);
    let insertedId: number;
    try {
      insertedId = await db.transaction(async (tx) => {
        if (requireLatestMessageId !== undefined) {
          await verifyLatestInboundBeforeClaimInTx(tx, numericThreadId, requireLatestMessageId);
        } else {
          await tx.execute(
            sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`,
          );
        }
        if (claimDraftId !== undefined) {
          await claimDraftForReplyInTx(tx, {
            siteId: numericSiteId,
            threadId: numericThreadId,
            claimDraftId,
            operatorEmail,
            requireHumanApproval,
            safetyFlags: emailSafety.safetyFlags,
            now,
          });
        }
        const [inserted] = await tx
          .insert(inboxMessages)
          .values({
            threadId: numericThreadId,
            siteId: numericSiteId,
            externalId: null,
            direction: 'outbound',
            fromEmail: fromAddress,
            fromName: null,
            toEmailsJson: recipients,
            ccEmailsJson: replyAllCc,
            subject,
            snippet,
            bodyText: body,
            ...(bodyHtml !== undefined ? { bodyHtml } : {}),
            attachmentsJson: uploadedAttachments.length > 0 ? uploadedAttachments : null,
            receivedAt: now,
            sentByEmail: operatorEmail,
          })
          .returning({ id: inboxMessages.id });

        await tx.insert(inboxOutboundDeliveries).values({
          deliveryUid,
          orgId: deliveryOrgId,
          siteId: numericSiteId,
          threadId: numericThreadId,
          messageId: inserted.id,
          provider: provider.provider,
          providerBindingKey: outboundChannel.bindingKey,
          headersJson: headers,
          acceptedByEmail: operatorEmail,
          acceptedAt: now,
          availableAt: now,
          createdAt: now,
          updatedAt: now,
        });

        await tx
          .update(inboxThreads)
          .set({
            lastMessageAt: now,
            unreadForOps: false,
            status: 'waiting',
            snoozedUntil: null,
          })
          .where(eq(inboxThreads.id, numericThreadId));
        return inserted.id;
      });
    } catch (err) {
      const replay = deliveryUid ? await findAcceptedDelivery(numericSiteId, deliveryUid) : null;
      if (replay && replay.threadId === numericThreadId) {
        return { messageId: replay.messageId, delivery: replay.delivery };
      }
      throw err;
    }

    publish(numericSiteId, {
      type: 'delivery_updated',
      siteId: numericSiteId,
      threadId: numericThreadId,
      messageId: insertedId,
      status: 'queued',
      unreadCount: await getUnreadCount(numericSiteId),
    });
    return {
      messageId: insertedId,
      delivery: { uid: deliveryUid, status: 'queued', acceptedAt: now.toISOString() },
    };
  }

  const sendStartedAt = new Date();
  await provider.send(outboundEmail);

  // DB insert is best-effort after a successful send. A failure here means
  // the email went out but we didn't log it locally — recoverable via the
  // CF email analytics dashboard.
  const now = new Date();
  const snippet = body.slice(0, 500);
  const insertedId = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM inbox_threads WHERE id = ${numericThreadId} FOR UPDATE`);
    await tx
      .update(inboxDrafts)
      .set({ sentAt: now, approvalStatus: 'sent' })
      .where(
        and(
          eq(inboxDrafts.siteId, numericSiteId),
          eq(inboxDrafts.threadId, numericThreadId),
          isNull(inboxDrafts.sentAt),
          ne(inboxDrafts.approvalStatus, 'rejected'),
          lte(inboxDrafts.createdAt, sendStartedAt),
        ),
      );
    const [inserted] = await tx
      .insert(inboxMessages)
      .values({
        threadId: numericThreadId,
        siteId: numericSiteId,
        externalId: null,
        direction: 'outbound',
        fromEmail: fromAddress,
        fromName: null,
        toEmailsJson: recipients,
        ccEmailsJson: replyAllCc,
        subject,
        snippet,
        bodyText: body,
        ...(bodyHtml !== undefined ? { bodyHtml } : {}),
        attachmentsJson: uploadedAttachments.length > 0 ? uploadedAttachments : null,
        receivedAt: sendStartedAt,
        sentByEmail: operatorEmail,
      })
      .returning({ id: inboxMessages.id });

    // Reply sent → thread is waiting on the customer unless a newer inbound
    // arrived while provider.send was in flight.
    await tx.execute(sql`
      UPDATE inbox_threads t
      SET
        last_message_at = GREATEST(t.last_message_at, ${sendStartedAt}),
        unread_for_ops = CASE
          WHEN EXISTS (
            SELECT 1 FROM inbox_messages im
            WHERE im.thread_id = t.id
              AND im.direction = 'inbound'
              AND im.received_at > ${sendStartedAt}
          ) THEN t.unread_for_ops
          ELSE false
        END,
        status = CASE
          WHEN EXISTS (
            SELECT 1 FROM inbox_messages im
            WHERE im.thread_id = t.id
              AND im.direction = 'inbound'
              AND im.received_at > ${sendStartedAt}
          ) THEN 'open'
          ELSE 'waiting'
        END,
        snoozed_until = null
      WHERE t.id = ${numericThreadId}
    `);

    return inserted.id;
  });

  if (site.orgId) {
    await markMailThreadTasksDone(site.orgId, numericSiteId, numericThreadId, now, sendStartedAt);
  }
  publish(numericSiteId, {
    type: 'thread_reply_sent',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });

  return { messageId: insertedId };
}

export async function markMailThreadTasksDone(
  _orgId: string,
  siteId: number,
  threadId: number,
  now = new Date(),
  createdAtOrBefore?: Date,
): Promise<void> {
  const cutoff = createdAtOrBefore ?? now;
  try {
    await db
      .update(inboxDrafts)
      .set({ sentAt: now })
      .where(
        and(
          eq(inboxDrafts.siteId, siteId),
          eq(inboxDrafts.threadId, threadId),
          isNull(inboxDrafts.sentAt),
          ne(inboxDrafts.approvalStatus, 'rejected'),
          lte(inboxDrafts.createdAt, cutoff),
        ),
      );
  } catch {
    // Non-fatal in minimal-schema tests
  }
}

// ─── Outbound send (new thread) ───────────────────────────────────────

export type SendNewMessageResult = {
  threadId: number;
  messageId: number;
  delivery?: DeliveryAcceptance;
};

// Local-part of the From address. The site domain is appended server-side;
// this regex blocks header-injection and address-spoofing via the local part.
const FROM_LOCAL_PART_RE = /^[a-z0-9._+-]+$/i;

// Pragmatic email validator: one @, non-empty halves, no whitespace, dot in
// the domain. Not RFC 5322 compliant on purpose — CF rejects garbage anyway,
// this is to catch obvious typos before we burn a CF send.
function isValidEmail(addr: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
}

function dailyRateLimitError(limit: number, sentLast24h: number): ApiError {
  return new ApiError({
    code: 'rate_limit_exceeded',
    httpStatus: 429,
    message: `Daily new-thread email limit exceeded (max ${limit} per 24h per site). Try again later.`,
    detail: { limit, window_hours: 24, sent_last_24h: sentLast24h },
  });
}

async function countNewThreadOutboundSince(
  executor: Pick<typeof db, 'execute'>,
  siteId: number,
  since: Date,
): Promise<number> {
  const [row] = (await executor.execute(sql`
    SELECT count(*)::int AS cnt
      FROM inbox_messages m
      JOIN inbox_threads t
        ON t.id = m.thread_id
       AND t.site_id = m.site_id
     WHERE m.site_id = ${siteId}
       AND m.direction = 'outbound'
       AND m.received_at >= ${since.toISOString()}::timestamptz
       AND t.channel = 'email'
       AND NOT EXISTS (
         SELECT 1
           FROM inbox_messages prev
          WHERE prev.thread_id = m.thread_id
            AND prev.id < m.id
       )
  `)) as unknown as Array<{ cnt?: number }>;
  return Number(row?.cnt ?? 0);
}

async function latestNewThreadScheduledAt(
  tx: Pick<typeof db, 'execute'>,
  siteId: number,
  pacingFloor: Date,
): Promise<Date | null> {
  const [row] = (await tx.execute(sql`
    SELECT max(GREATEST(d.available_at, d.accepted_at)) AS latest_at
      FROM inbox_outbound_deliveries d
     WHERE d.site_id = ${siteId}
       AND d.provider NOT IN ('telegram', 'discord')
       AND (
         d.available_at > ${pacingFloor.toISOString()}::timestamptz
         OR d.accepted_at > ${pacingFloor.toISOString()}::timestamptz
       )
       AND NOT EXISTS (
         SELECT 1
           FROM inbox_messages prev
          WHERE prev.thread_id = d.thread_id
            AND prev.id < d.message_id
       )
  `)) as unknown as Array<{ latest_at?: Date | string | null }>;
  const raw = row?.latest_at;
  if (!raw) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Compose and send a new outbound email that is NOT a reply to an existing
// thread. Creates a fresh thread + outbound message, then publishes a
// `thread_new` SSE event so UIs can light it up. The customer's reply will
// be threaded automatically by `handleInboundWebhook` via the normalized
// subject + participant overlap match.
//
// Mirrors `sendReply`'s send-first-log-second contract: a successful CF
// send followed by a DB failure leaves an unlogged outbound — recoverable
// via the CF audit log. The reverse would have us claim we sent when we
// didn't, which is worse.
export async function sendNewMessage(
  siteId: number | string,
  {
    to,
    cc,
    subject,
    body,
    bodyHtml,
    fromLocal,
    operatorEmail,
    attachments,
    deliveryOrgId,
    deliveryRequestRecordId,
  }: {
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    // Optional HTML part (S8b / KEH-141): text + html -> multipart/alternative.
    // Absent -> the outbound payload is byte-identical to the text-only path.
    bodyHtml?: string;
    fromLocal?: string;
    operatorEmail: string;
    attachments?: Array<{ filename: string; contentType: string; content: Buffer }>;
    deliveryOrgId?: string;
    deliveryRequestRecordId?: number;
  },
): Promise<SendNewMessageResult> {
  const numericSiteId = toSiteId(siteId);

  if (!subject || !subject.trim()) throw new Error('subject_required');
  if (!body || !body.trim()) throw new Error('body_required');
  if (!operatorEmail) throw new Error('operator identity missing');
  if (!Array.isArray(to) || to.length === 0) throw new Error('no_recipients');

  const toClean = to.map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (toClean.length === 0) throw new Error('no_recipients');
  for (const e of toClean) if (!isValidEmail(e)) throw new Error(`invalid_recipient: ${e}`);
  const ccClean = (cc ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const e of ccClean) if (!isValidEmail(e)) throw new Error(`invalid_cc: ${e}`);
  assertNewThreadRecipientCount(toClean.length, ccClean.length);

  const localPart = (fromLocal ?? 'support').trim();
  if (!FROM_LOCAL_PART_RE.test(localPart)) throw new Error('invalid_from_local_part');

  if (deliveryRequestRecordId !== undefined) {
    const replay = await findAcceptedInboxDeliveryForRequest(
      numericSiteId,
      deliveryRequestRecordId,
    );
    if (replay) {
      return {
        threadId: replay.threadId,
        messageId: replay.messageId,
        delivery: replay.delivery,
      };
    }
  }
  const deliveryUid = deliveryOrgId ? deliveryUidForRequest(deliveryRequestRecordId) : null;

  // Durable DB-backed rolling 24h cap per site (replaces the old in-memory
  // 10/hour limit). Re-checked under a per-site advisory lock inside the
  // commit transaction below for async delivery mode.
  const dailyLimit = newThreadDailyLimit();
  const preCheckCount = await countNewThreadOutboundSince(
    db,
    numericSiteId,
    new Date(Date.now() - NEW_THREAD_WINDOW_MS),
  );
  if (preCheckCount >= dailyLimit) {
    throw dailyRateLimitError(dailyLimit, preCheckCount);
  }

  const [site] = await db
    .select({
      id: sites.id,
      domain: sites.domain,
      cfEmailAccountId: sites.cfEmailAccountId,
      cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      cfEmailTokenCiphertextKeyId: sites.cfEmailTokenCiphertextKeyId,
    })
    .from(sites)
    .where(eq(sites.id, numericSiteId));
  if (!site) throw new Error('site_not_found');

  const emailSafety = checkInboxOutboundSafety({
    body,
    channel: 'email',
    visibility: 'private',
    siteDomain: site.domain,
  });
  if (!emailSafety.ok) {
    throw new ApiError({
      code: 'outbound_safety_blocked',
      httpStatus: 422,
      message: 'Outbound email blocked by safety checks.',
      detail: { safety_flags: emailSafety.safetyFlags, details: emailSafety.details },
    });
  }

  // Provider resolution (S8b/S2E): active site_integrations email row wins;
  // no row -> owner-bound legacy per-site columns only.
  const outboundChannel = await resolveOutboundChannel(numericSiteId, site);
  const provider = outboundChannel.provider;

  const requested = `${localPart.toLowerCase()}@${site.domain.toLowerCase()}`;
  const fromAddress = fromLocal === undefined ? (outboundChannel.address ?? requested) : requested;
  if (
    !(await senderAllowed(
      numericSiteId,
      site.domain,
      outboundChannel,
      fromAddress,
      activeSenderAlias,
    ))
  ) {
    throw new ApiError({
      code: 'sender_not_authorized',
      httpStatus: 422,
      message: 'Select the configured sender or an active address on this site.',
    });
  }

  // Strip our own from-address out of recipients in case the operator listed
  // it (no point emailing ourselves and it confuses thread participant set).
  const finalTo = toClean.filter((e) => e !== fromAddress);
  if (finalTo.length === 0) throw new Error('no_recipients');
  const finalCc = ccClean.filter((e) => e !== fromAddress);

  // Upload outbound attachments to R2 before sending. Mirrors `sendReply`'s
  // UUID-keyed flow so we don't need a message-row ID first (preserves the
  // "send first, log second" safety property). If CF send fails afterwards
  // the R2 objects become orphans until the orphan sweep reclaims them.
  const tempId = crypto.randomUUID();
  const uploadedAttachments: InboxAttachment[] = [];
  const outboundAttachments: { filename: string; content: Buffer; contentType: string }[] = [];

  if (attachments && attachments.length > 0) {
    // Guard: total base64 size must leave room for body/headers (25 MiB CF hard limit)
    const totalRaw = attachments.reduce((s, a) => s + a.content.length, 0);
    const base64Overhead = Math.ceil(totalRaw / 3) * 4;
    if (base64Overhead > 24 * 1024 * 1024) throw new Error('payload_too_large');

    for (let i = 0; i < attachments.length; i++) {
      const a = attachments[i];
      const sfn = safeFilename(a.filename, `attachment-${i}`);
      const keyOverride = `inbox/${numericSiteId}/out-${tempId}/${i}-${sfn}`;
      // Fail the whole send if any attachment upload fails. Sending the email
      // while the local record says storage_key=null would let the customer
      // receive a file the operator can never re-download from our UI.
      const { storageKey, sha256 } = await putAttachment({
        siteId: numericSiteId,
        messageId: 0,
        idx: i,
        filename: a.filename,
        contentType: a.contentType,
        body: a.content,
        keyOverride,
      });
      uploadedAttachments.push({
        filename: a.filename,
        content_type: a.contentType,
        size: a.content.length,
        storage_key: storageKey,
        sha256,
        content_id: null,
        disposition: 'attachment',
        attachment_error: null,
      });
      outboundAttachments.push({
        filename: sfn,
        content: a.content,
        contentType: a.contentType,
      });
    }
  }

  const outboundEmail = {
    from: fromAddress,
    to: finalTo,
    ...(finalCc.length > 0 ? { cc: finalCc } : {}),
    subject,
    text: body,
    ...(bodyHtml !== undefined ? { html: bodyHtml } : {}),
    ...(outboundAttachments.length > 0 ? { attachments: outboundAttachments } : {}),
  };
  if (provider.provider === 'cloudflare_email') assertCloudflareEmailSize(outboundEmail);

  if (!deliveryOrgId) {
    // Preserve the legacy provider-first guarantee while the feature flag is
    // disabled. Durable mode performs this call in the runner instead.
    await provider.send(outboundEmail);
  }

  const snippet = body.slice(0, 500);
  const participants = mergeParticipants([], [fromAddress, ...finalTo, ...finalCc]);

  let result:
    | {
        threadId: number;
        messageId: number;
        acceptedAt: Date;
        replayed: false;
      }
    | {
        threadId: number;
        messageId: number;
        delivery: DeliveryAcceptance;
        replayed: true;
      };
  try {
    result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${numericSiteId}, hashtext('inbox-send-new'))`,
      );

      if (deliveryUid && deliveryRequestRecordId !== undefined) {
        const [existing] = await tx
          .select({
            deliveryUid: inboxOutboundDeliveries.deliveryUid,
            threadId: inboxOutboundDeliveries.threadId,
            messageId: inboxOutboundDeliveries.messageId,
            status: inboxOutboundDeliveries.status,
            acceptedAt: inboxOutboundDeliveries.acceptedAt,
          })
          .from(inboxOutboundDeliveries)
          .where(
            and(
              eq(inboxOutboundDeliveries.siteId, numericSiteId),
              eq(inboxOutboundDeliveries.deliveryUid, deliveryUid),
            ),
          )
          .limit(1);
        if (existing) {
          return {
            threadId: existing.threadId,
            messageId: existing.messageId,
            delivery: {
              uid: existing.deliveryUid,
              status: existing.status as InboxDeliveryStatus,
              acceptedAt: existing.acceptedAt.toISOString(),
            },
            replayed: true as const,
          };
        }
      }

      const txNow = new Date();

      // In async delivery mode the provider call has not run yet, so enforce
      // the daily cap atomically under the per-site lock. Never abort legacy
      // sync persistence after provider.send() already succeeded.
      if (deliveryOrgId) {
        const txCount = await countNewThreadOutboundSince(
          tx,
          numericSiteId,
          new Date(txNow.getTime() - NEW_THREAD_WINDOW_MS),
        );
        if (txCount >= dailyLimit) {
          throw dailyRateLimitError(dailyLimit, txCount);
        }
      }

      // New thread → status 'waiting' (we sent, awaiting customer reply).
      // `unread_for_ops = false` because we're the originator; the badge should
      // light up only when the customer actually responds.
      const [thread] = await tx
        .insert(inboxThreads)
        .values({
          siteId: numericSiteId,
          subject,
          participantEmailsJson: participants,
          status: 'waiting',
          lastMessageAt: txNow,
          unreadForOps: false,
        })
        .returning({ id: inboxThreads.id });

      const [message] = await tx
        .insert(inboxMessages)
        .values({
          threadId: thread.id,
          siteId: numericSiteId,
          externalId: null,
          direction: 'outbound',
          fromEmail: fromAddress,
          fromName: null,
          toEmailsJson: finalTo,
          ccEmailsJson: finalCc,
          subject,
          snippet,
          bodyText: body,
          ...(bodyHtml !== undefined ? { bodyHtml } : {}),
          attachmentsJson: uploadedAttachments.length > 0 ? uploadedAttachments : null,
          receivedAt: txNow,
          sentByEmail: operatorEmail,
        })
        .returning({ id: inboxMessages.id });

      if (deliveryOrgId && deliveryUid) {
        const pacingSec = newThreadPacingSec();
        const scheduledAvailableAt =
          pacingSec > 0
            ? computeNewThreadAvailableAt(
                txNow,
                await latestNewThreadScheduledAt(
                  tx,
                  numericSiteId,
                  new Date(txNow.getTime() - pacingSec * 1000),
                ),
                pacingSec,
              )
            : txNow;
        await tx.insert(inboxOutboundDeliveries).values({
          deliveryUid,
          orgId: deliveryOrgId,
          siteId: numericSiteId,
          threadId: thread.id,
          messageId: message.id,
          provider: provider.provider,
          providerBindingKey: outboundChannel.bindingKey,
          headersJson: {},
          acceptedByEmail: operatorEmail,
          acceptedAt: txNow,
          availableAt: scheduledAvailableAt,
          createdAt: txNow,
          updatedAt: txNow,
        });
      }

      return {
        threadId: thread.id,
        messageId: message.id,
        acceptedAt: txNow,
        replayed: false as const,
      };
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const replay =
      deliveryUid && deliveryRequestRecordId !== undefined
        ? await findAcceptedDelivery(numericSiteId, deliveryUid)
        : null;
    if (replay) {
      return {
        threadId: replay.threadId,
        messageId: replay.messageId,
        delivery: replay.delivery,
      };
    }
    throw err;
  }

  if (result.replayed) {
    return {
      threadId: result.threadId,
      messageId: result.messageId,
      delivery: result.delivery,
    };
  }

  publish(numericSiteId, {
    type: 'thread_new',
    siteId: numericSiteId,
    threadId: result.threadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });

  return {
    threadId: result.threadId,
    messageId: result.messageId,
    ...(deliveryUid
      ? {
          delivery: {
            uid: deliveryUid,
            status: 'queued' as const,
            acceptedAt: result.acceptedAt.toISOString(),
          },
        }
      : {}),
  };
}

// ─── Thread mutations ─────────────────────────────────────────────────

async function assertThread(siteId: number | string, threadId: number | string): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);
  const [row] = await db
    .select({ id: inboxThreads.id })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, numericThreadId), eq(inboxThreads.siteId, numericSiteId)));
  if (!row) throw new Error('thread_not_found');
}

// Shared terminal-state transition for archive (closed) and spam. Both clear
// the unread badge and snooze timer, retire unsent drafts so nothing queued
// can still go out on the thread, and mark the mail tasks done.
async function retireThread(
  siteId: number | string,
  threadId: number | string,
  status: 'closed' | 'spam',
): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  await assertThread(numericSiteId, numericThreadId);
  const [siteRow] = await db
    .select({ orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, numericSiteId))
    .limit(1);
  const now = new Date();
  await db.transaction(async (tx) => {
    await retireInboxThreadInTx(tx, {
      siteId: numericSiteId,
      threadId: numericThreadId,
      status,
      now,
    });
  });
  if (siteRow?.orgId) {
    await markMailThreadTasksDone(siteRow.orgId, numericSiteId, numericThreadId, now);
  }
  publish(numericSiteId, {
    type: 'thread_updated',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });
}

export async function closeThread(
  siteId: number | string,
  threadId: number | string,
  opts: { skipDiscordArchive?: boolean } = {},
): Promise<void> {
  await retireThread(siteId, threadId, 'closed');
  if (!opts.skipDiscordArchive) {
    await archiveDiscordTicketThread({
      siteId: toSiteId(siteId),
      threadId: toThreadId(threadId),
    });
  }
}

// Mark a thread as spam (operator / local support worker verdict). Reversible:
// reopenThread() moves it back to 'open'.
export async function markThreadSpam(
  siteId: number | string,
  threadId: number | string,
): Promise<void> {
  await retireThread(siteId, threadId, 'spam');
}

export async function reopenThread(
  siteId: number | string,
  threadId: number | string,
): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  await assertThread(numericSiteId, numericThreadId);
  await db
    .update(inboxThreads)
    .set({
      status: 'open',
      snoozedUntil: null,
      classification: 'support',
      classificationReason: 'reopened_by_operator',
    })
    .where(eq(inboxThreads.id, numericThreadId));
  publish(numericSiteId, {
    type: 'thread_updated',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });
}

export async function snoozeThread(
  siteId: number | string,
  threadId: number | string,
  until: string,
): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  await assertThread(numericSiteId, numericThreadId);
  const untilDate = new Date(until);
  if (Number.isNaN(untilDate.getTime())) throw new Error('invalid_snooze_until');
  if (untilDate.getTime() <= Date.now()) throw new Error('snooze_until_in_past');
  // Also zero unread — snoozing means "I saw this, park it". Keeping unread
  // would leave a stale badge on the site switcher until the thread wakes.
  await db
    .update(inboxThreads)
    .set({ status: 'snoozed', snoozedUntil: untilDate, unreadForOps: false })
    .where(eq(inboxThreads.id, numericThreadId));
  publish(numericSiteId, {
    type: 'thread_updated',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });
}

// Runner: promote every snoozed thread whose timer has passed back to
// 'open'. Called on the minute by the Nitro cron plugin.
export async function wakeExpiredSnoozes(): Promise<{ woken: number; siteIds: number[] }> {
  const rows = await db
    .select({ id: inboxThreads.id, siteId: inboxThreads.siteId })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.status, 'snoozed'), lte(inboxThreads.snoozedUntil, new Date())));
  if (rows.length === 0) return { woken: 0, siteIds: [] };

  const ids = rows.map((r) => r.id);
  await db
    .update(inboxThreads)
    .set({ status: 'open', snoozedUntil: null, unreadForOps: true })
    .where(inArray(inboxThreads.id, ids));

  const affectedSites = [...new Set(rows.map((r) => r.siteId))];
  for (const siteId of affectedSites) {
    publish(siteId, {
      type: 'thread_updated',
      siteId,
      threadId: 0,
      unreadCount: await getUnreadCount(siteId),
    });
  }
  return { woken: rows.length, siteIds: affectedSites };
}

export async function assignThread(
  siteId: number | string,
  threadId: number | string,
  email: string | null,
): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  await assertThread(numericSiteId, numericThreadId);
  await db
    .update(inboxThreads)
    .set({ assigneeEmail: email })
    .where(eq(inboxThreads.id, numericThreadId));
  publish(numericSiteId, {
    type: 'thread_updated',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });
}

export async function markThreadRead(
  siteId: number | string,
  threadId: number | string,
): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  await assertThread(numericSiteId, numericThreadId);
  await db
    .update(inboxThreads)
    .set({ unreadForOps: false })
    .where(eq(inboxThreads.id, numericThreadId));
  publish(numericSiteId, {
    type: 'thread_updated',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });
}

export async function markThreadUnread(
  siteId: number | string,
  threadId: number | string,
): Promise<void> {
  const numericSiteId = toSiteId(siteId);
  const numericThreadId = toThreadId(threadId);

  await assertThread(numericSiteId, numericThreadId);
  await db
    .update(inboxThreads)
    .set({ unreadForOps: true })
    .where(eq(inboxThreads.id, numericThreadId));
  publish(numericSiteId, {
    type: 'thread_updated',
    siteId: numericSiteId,
    threadId: numericThreadId,
    unreadCount: await getUnreadCount(numericSiteId),
  });
}

export type MarkAllThreadsReadOptions = {
  status?: ThreadStatus | 'all';
  channel?: InboxChannel | 'all';
  search?: string;
  assignee?: string;
  unassigned?: boolean;
  from?: string;
};

export type MarkAllThreadsReadResult = {
  updated: number;
  unreadCount: number;
};

// Scoped bulk mark-read: ONLY clears `unread_for_ops` on matching threads for
// the given site. Never changes thread status, retires/approves drafts, or
// sends messages.
export async function markAllThreadsRead(
  siteId: number | string,
  opts: MarkAllThreadsReadOptions = {},
): Promise<MarkAllThreadsReadResult> {
  const numericSiteId = toSiteId(siteId);
  const trimmedSearch = opts.search?.trim().slice(0, 200) || undefined;
  const conditions = [eq(inboxThreads.siteId, numericSiteId), eq(inboxThreads.unreadForOps, true)];

  // Match inboxQueue() semantics: Primary view (`status` omitted or 'all' without
  // search) excludes spam so bulk mark-read never clears spam unread state.
  if (opts.status && opts.status !== 'all') {
    conditions.push(eq(inboxThreads.status, opts.status));
  } else if (!trimmedSearch) {
    conditions.push(ne(inboxThreads.status, 'spam'));
  }

  if (opts.channel && opts.channel !== 'all') {
    conditions.push(eq(inboxThreads.channel, opts.channel));
  }

  if (trimmedSearch) {
    const pattern = `%${trimmedSearch}%`;
    conditions.push(
      sql`(
        ${inboxThreads.subject} ILIKE ${pattern}
        OR ${inboxThreads.tgUsername} ILIKE ${pattern}
        OR ${inboxThreads.externalSenderHandle} ILIKE ${pattern}
        OR ${inboxThreads.externalUserId} ILIKE ${pattern}
        OR ${inboxThreads.participantEmailsJson}::text ILIKE ${pattern}
        OR EXISTS (
          SELECT 1
          FROM ${inboxMessages}
          WHERE ${inboxMessages.threadId} = ${inboxThreads.id}
            AND (
              ${inboxMessages.fromEmail} ILIKE ${pattern}
              OR ${inboxMessages.senderHandle} ILIKE ${pattern}
              OR ${inboxMessages.fromName} ILIKE ${pattern}
              OR ${inboxMessages.snippet} ILIKE ${pattern}
              OR ${inboxMessages.bodyText} ILIKE ${pattern}
            )
        )
      )`,
    );
  }

  if (opts.unassigned === true) {
    conditions.push(isNull(inboxThreads.assigneeEmail));
  } else if (opts.assignee) {
    conditions.push(eq(inboxThreads.assigneeEmail, opts.assignee.toLowerCase()));
  }

  if (opts.from) {
    const fromEmail = opts.from.toLowerCase();
    conditions.push(sql`EXISTS (
      SELECT 1 FROM ${inboxMessages}
      WHERE ${inboxMessages.threadId} = ${inboxThreads.id}
        AND ${inboxMessages.direction} = 'inbound'
        AND lower(${inboxMessages.fromEmail}) = ${fromEmail}
    )`);
  }

  const updatedRows = await db
    .update(inboxThreads)
    .set({ unreadForOps: false })
    .where(and(...conditions))
    .returning({ id: inboxThreads.id });

  const unreadCount = await getUnreadCount(numericSiteId);
  if (updatedRows.length > 0) {
    publish(numericSiteId, {
      type: 'thread_updated',
      siteId: numericSiteId,
      threadId: 0,
      unreadCount,
    });
  }

  return { updated: updatedRows.length, unreadCount };
}
