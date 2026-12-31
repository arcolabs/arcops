import type { ReasoningCustomerDossier } from '@/lib/employee-protocol-types';

export type InboxStatus = 'open' | 'waiting' | 'snoozed' | 'closed' | 'spam';
export type InboxClassification = 'support' | 'marketing' | 'phishing' | 'spam' | 'auto_reply';
export type InboxDecisionProfile = 'lead_gen' | 'saas_support';
export type InboxDecisionStatus = 'pending' | 'completed' | 'failed' | 'skipped';
export type InboxDecisionAction = 'none' | 'scored_only' | 'suppressed_noise' | 'flagged_urgent';

export type InboxThreadDecision = {
  status: InboxDecisionStatus;
  profile: InboxDecisionProfile;
  model: string;
  intent: string | null;
  intent_confidence: number | null;
  quality_score: number | null;
  severity_score: number | null;
  score_confidence: number | null;
  suppress_probability: number | null;
  signals: Record<string, unknown> | null;
  action_taken: InboxDecisionAction | null;
  evaluated_at: string | null;
};
export type InboxChannel = 'email' | 'telegram' | 'discord' | 'web_widget';
export type InboxChannelFilter = 'all' | InboxChannel;
export type InboxVisibility = 'private' | 'public_group';
export type InboxDeliveryStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';
export type InboxProviderEventStatus = 'delivered' | 'bounced' | 'failed' | 'complained';

export type InboxDeliveryAcceptance = {
  uid: string;
  status: 'queued';
  acceptedAt: string;
};

export type InboxSiteSummary = {
  id: number;
  name: string;
  domain: string;
  logo_url: string | null;
  unread: number;
  open_threads: number;
};

export type InboxSummary = {
  totals: { unread: number; open_threads: number };
  sites: InboxSiteSummary[];
};

export type DiscordChannelContext = {
  guild_id?: string | null;
  channel_id?: string | null;
  parent_channel_id?: string | null;
  channel_name?: string | null;
  thread_id?: string | null;
  is_thread?: boolean | null;
  bot_id?: number | null;
  last_inbound_message_id?: string | null;
};

export type InboxThread = {
  id: number;
  site_id: number;
  channel?: InboxChannel;
  visibility?: InboxVisibility;
  conversation_key?: string | null;
  external_sender_id?: string | null;
  external_sender_handle?: string | null;
  external_user_id?: string | null;
  channel_context_json?: DiscordChannelContext | null;
  tg_bot_id?: number | null;
  tg_chat_id?: number | null;
  tg_topic_id?: number | null;
  tg_user_id?: number | null;
  tg_username?: string | null;
  last_inbound_tg_message_id?: number | null;
  human_takeover_until?: string | null;
  subject: string | null;
  participant_emails: string[];
  status: InboxStatus;
  classification?: InboxClassification | null;
  classification_reason?: string | null;
  decision?: InboxThreadDecision | null;
  snoozed_until: string | null;
  last_message_at: string;
  assignee_email: string | null;
  unread_for_ops: boolean;
  created_at: string;
};

export type InboxQueueThread = InboxThread & {
  site_name: string;
  site_domain: string;
  site_logo_url: string | null;
  message_count: number;
  latest_message_id: number | null;
  latest_direction: 'inbound' | 'outbound' | null;
  latest_snippet: string | null;
  contact_email: string | null;
  contact_handle?: string | null;
  contact_name: string | null;
  has_attachments: boolean;
  draft_count: number;
  customer_net_revenue_cents?: number;
  customer_subscription_status?: string | null;
  customer_total_sessions?: number;
};

export type TelegramQuotedContext = {
  messageId: number;
  senderId?: number | null;
  senderUsername?: string | null;
  senderName?: string | null;
  text?: string | null;
};

export type InboxMessage = {
  id: number;
  thread_id: number;
  site_id: number;
  external_id: string | null;
  direction: 'inbound' | 'outbound';
  from_email: string | null;
  from_name: string | null;
  sender_handle?: string | null;
  channel_meta?: {
    quoted_context?: TelegramQuotedContext | null;
    [key: string]: unknown;
  } | null;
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

export type InboxMessageBody = {
  text: string | null;
  html: string | null;
  attachments: Array<{
    filename: string | null;
    content_type: string | null;
    size: number | null;
    attachment_error?: 'fetch_failed' | 'oversized' | 'upload_failed' | null;
    downloadable?: boolean;
  }>;
  text_source: 'body' | 'snippet_fallback';
  truncated: boolean;
};

import type { RequestedDraftStatus } from '@/lib/requested-draft';

export type { RequestedDraftStatus, RequestedDraftState } from '@/lib/requested-draft';

export type InboxDraftItem = {
  id: number;
  site_id: number;
  thread_id: number;
  author_user_id: number | null;
  investigation_summary: string | null;
  body_text: string;
  body_html: string | null;
  approval_status?: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'sent' | string;
  source?: 'human' | 'agent_daemon' | 'cli' | string;
  approved_by_email?: string | null;
  approved_at?: string | null;
  safety_flags?: string[];
  created_at: string;
};

export type InboxThreadDetail = {
  thread: InboxThread;
  messages: InboxMessage[];
  drafts?: InboxDraftItem[];
  requested_draft?: RequestedDraftStatus | null;
  customer_dossier?: ReasoningCustomerDossier | null;
};

export type TelegramModerationOverride = {
  override: 'trusted' | 'blocked';
  reason: string | null;
  created_by_email: string | null;
  updated_at: string;
};

export type TelegramModerationActionItem = {
  id: number;
  kind: string;
  action: string;
  status: string;
  chat_id: number;
  decision_intent: string | null;
  decision_confidence: number | null;
  reason: string | null;
  actor_email: string | null;
  deleted_message_ids: number[];
  notice_message_id: number | null;
  reverted_at: string | null;
  reverted_by_email: string | null;
  created_at: string;
};

export type TelegramModerationContext = {
  override: TelegramModerationOverride | null;
  actions: TelegramModerationActionItem[];
};

export type TelegramRecentGroupMessage = {
  id: number;
  thread_id: number;
  direction: string;
  sender_handle: string | null;
  body_text: string | null;
  received_at: string;
  is_current_thread: boolean;
};

export type TelegramRelatedThread = {
  id: number;
  visibility: string;
  tg_chat_id: number | null;
  tg_topic_id: number | null;
  status: string;
  classification: string | null;
  last_message_at: string;
};

export type DiscordModerationOverride = {
  override: 'trusted' | 'blocked';
  reason: string | null;
  created_by_email: string | null;
  updated_at: string;
};

export type DiscordModerationActionItem = {
  id: number;
  kind: string;
  action: string;
  status: string;
  guild_id: string;
  channel_id: string;
  thread_id_external: string | null;
  decision_intent: string | null;
  decision_confidence: number | null;
  reason: string | null;
  actor_email: string | null;
  deleted_message_ids: string[];
  notice_channel_id: string | null;
  notice_message_id: string | null;
  reverted_at: string | null;
  reverted_by_email: string | null;
  created_at: string;
};

export type DiscordModerationContext = {
  override: DiscordModerationOverride | null;
  actions: DiscordModerationActionItem[];
};

export type DiscordRelatedThread = {
  id: number;
  visibility: string;
  guild_id: string | null;
  channel_id: string | null;
  thread_id_external: string | null;
  status: string;
  classification: string | null;
  last_message_at: string;
};

export type InboxCustomerContext = {
  channel?: InboxChannel;
  visibility?: InboxVisibility;
  tg_verified?: boolean | null;
  tg_user_id?: number | null;
  tg_username?: string | null;
  discord_verified?: boolean | null;
  discord_user_id?: string | null;
  discord_username?: string | null;
  customer_matched?: boolean;
  product_user_id?: number | null;
  counterparty_email: string | null;
  moderation?: TelegramModerationContext | DiscordModerationContext | null;
  recent_group_messages?: TelegramRecentGroupMessage[];
  related_tg_threads?: TelegramRelatedThread[];
  related_discord_threads?: DiscordRelatedThread[];
  stripe: {
    matched: boolean;
    customer_id?: string;
    customer_ids?: string[];
    email?: string;
    first_seen?: string;
    lifetime_gross_cents?: number;
    lifetime_refund_cents?: number;
    lifetime_dispute_withdrawn_cents?: number;
    lifetime_dispute_reversed_cents?: number;
    lifetime_net_cents?: number;
    refund_count?: number;
    subscription?: {
      status: string | null;
      mrr_cents: number | null;
      plan_interval: string | null;
      plan_amount_cents?: number | null;
      started_at?: string | null;
      current_period_end: string | null;
      cancel_at_period_end: boolean | null;
    } | null;
  };
  attribution: {
    first: {
      source: string | null;
      medium: string | null;
      campaign: string | null;
      referrer: string | null;
      landing: string | null;
    };
    last: {
      source: string | null;
      medium: string | null;
      campaign: string | null;
      referrer: string | null;
      landing: string | null;
    };
  } | null;
  other_threads: Array<{
    id: number;
    channel?: InboxChannel;
    subject: string | null;
    status: InboxStatus;
    last_message_at: string;
    site_id: number;
    site_name: string;
    site_domain: string;
  }>;
};

export type TelegramLinkTokenResponse = {
  token: string;
  start_param: string;
  start_command: string;
  deep_link_url: string | null;
  bot_username: string | null;
  product_user_id: number | null;
  email: string | null;
  expires_at: string;
};

export type ThreadCounts = Record<InboxStatus, number>;

export type ThreadListPayload = {
  threads: InboxQueueThread[];
  counts: ThreadCounts;
  nextCursor: string | null;
};

export function inboxQueueUrl(
  siteId: number | undefined,
  filters: {
    channel?: InboxChannelFilter;
    status: InboxStatus | 'all';
    unread: boolean;
    search?: string;
    cursor?: string | null;
  },
): string {
  const params = new URLSearchParams({ limit: '50' });
  if (siteId != null) params.set('site', String(siteId));
  if (filters.channel && filters.channel !== 'all') params.set('channel', filters.channel);
  if (filters.status !== 'all') params.set('status', filters.status);
  if (filters.unread) params.set('unread', 'true');
  if (filters.search?.trim()) params.set('search', filters.search.trim());
  if (filters.cursor) params.set('cursor', filters.cursor);
  return `/api/inbox/threads?${params.toString()}`;
}

export function channelBadgeLabel(
  channel?: InboxChannel | null,
  visibility?: InboxVisibility | null,
): string {
  if (channel === 'discord') {
    return visibility === 'private' ? 'Discord Ticket' : 'Discord';
  }
  if (channel === 'telegram') {
    return visibility === 'public_group' ? 'TG · Public Group' : 'TG · DM';
  }
  if (channel === 'web_widget') {
    return 'Widget';
  }
  return 'Email';
}

export function formatDiscordChannelLabel(
  thread: Pick<InboxThread, 'channel' | 'channel_context_json'>,
): string | null {
  if (thread.channel !== 'discord') return null;
  const rawName = thread.channel_context_json?.channel_name?.trim().replace(/^#+/, '');
  return rawName ? `#${rawName}` : null;
}

export function discordThreadKindLabel(
  thread: Pick<InboxThread, 'channel' | 'visibility' | 'channel_context_json'>,
): string | null {
  if (thread.channel !== 'discord') return null;
  if (thread.visibility === 'private') return 'Private Ticket';
  if (thread.channel_context_json?.is_thread === true) return 'Thread';
  return null;
}

export function formatTelegramHandle(
  username?: string | null,
  tgUserId?: number | null,
): string | null {
  if (username?.trim()) {
    const clean = username.trim().replace(/^@/, '');
    if (clean) return `@${clean}`;
  }
  if (typeof tgUserId === 'number' && Number.isFinite(tgUserId)) {
    return `tg:${tgUserId}`;
  }
  return null;
}

export function draftApprovalLabel(status?: string | null): string {
  if (status === 'pending_approval') return 'Pending approval';
  if (status === 'approved') return 'Approved';
  if (status === 'rejected') return 'Rejected';
  if (status === 'sent') return 'Sent';
  return 'Draft';
}

export function isPublicGroupDraftSafetyBlocked(
  thread: Pick<InboxThread, 'visibility'>,
  draft?: Pick<InboxDraftItem, 'safety_flags'> | null,
): boolean {
  return thread.visibility === 'public_group' && (draft?.safety_flags?.length ?? 0) > 0;
}

export function threadParticipants(thread: InboxThread): string {
  if (thread.participant_emails.length > 0) {
    return thread.participant_emails.join(', ');
  }
  if (thread.channel === 'discord') {
    const handle = thread.external_sender_handle?.trim();
    if (handle) return handle;
    if (thread.external_sender_id?.trim()) return `discord:${thread.external_sender_id.trim()}`;
    return 'Unknown sender';
  }
  const tgHandle = formatTelegramHandle(thread.tg_username, thread.tg_user_id);
  return tgHandle ?? 'Unknown sender';
}

export function statusLabel(status: InboxStatus): string {
  if (status === 'open') return 'Needs reply';
  if (status === 'waiting') return 'Waiting on customer';
  if (status === 'closed') return 'Resolved';
  if (status === 'spam') return 'Spam';
  return 'Snoozed';
}

export type ThreadStateBadge = {
  label: string;
  kind: 'open' | 'pending_approval' | 'waiting' | 'snoozed' | 'closed';
};

export function isThreadUnread(thread: Pick<InboxThread, 'unread_for_ops'>): boolean {
  return Boolean(thread.unread_for_ops);
}

export function threadHasPendingDraft(
  thread: Pick<InboxThread, 'status'> & { draft_count?: number },
): boolean {
  return thread.status !== 'closed' && thread.status !== 'spam' && (thread.draft_count ?? 0) > 0;
}

// Distinct, restrained lifecycle badges so ticket state and pending drafts never
// conflate with read/unread (`unread_for_ops`).
export function threadStatusBadges(
  thread: Pick<InboxThread, 'status'>,
  hasDraft: boolean,
): ThreadStateBadge[] {
  const badges: ThreadStateBadge[] = [];
  if (thread.status === 'open') {
    badges.push({ label: 'Open', kind: 'open' });
  } else if (thread.status === 'waiting') {
    badges.push({ label: 'Waiting', kind: 'waiting' });
  } else if (thread.status === 'snoozed') {
    badges.push({ label: 'Snoozed', kind: 'snoozed' });
  } else if (thread.status === 'closed') {
    badges.push({ label: 'Closed', kind: 'closed' });
  }
  if (hasDraft && thread.status !== 'closed' && thread.status !== 'spam') {
    badges.push({ label: 'Pending approval', kind: 'pending_approval' });
  }
  return badges;
}

export function markAllReadTargetSiteId(
  defaultSiteId: number,
  selectedProductFilter: number | 'all',
): number {
  return selectedProductFilter === 'all' ? defaultSiteId : selectedProductFilter;
}

export function canMarkAllReadInScope(opts: {
  loadedThreads: ReadonlyArray<Pick<InboxQueueThread, 'site_id' | 'unread_for_ops'>>;
  targetSiteId: number;
  targetSiteUnread?: number;
  status: InboxStatus | 'all';
  channel: InboxChannelFilter;
  search?: string;
}): boolean {
  const hasLoadedUnread = opts.loadedThreads.some(
    (thread) => thread.site_id === opts.targetSiteId && Boolean(thread.unread_for_ops),
  );
  if (hasLoadedUnread) return true;
  const isUnfilteredPrimary =
    opts.status === 'all' && opts.channel === 'all' && !opts.search?.trim();
  return isUnfilteredPrimary && (opts.targetSiteUnread ?? 0) > 0;
}

export function telegramModerationActionLabel(
  action: string,
  status?: string,
  deletedCount?: number,
): string {
  const isRestrict = action === 'delete_and_restrict_24h' || action === 'manual_delete_mute';
  if (isRestrict && status === 'failed') return 'Mute failed';
  if (isRestrict && status === 'reverted') return 'Mute reverted';
  if (isRestrict && status === 'applied' && typeof deletedCount === 'number') {
    return deletedCount > 0 ? 'Deleted & muted 24h' : 'Muted 24h';
  }
  switch (action) {
    case 'delete_pii_notice':
      return 'PII redacted';
    case 'delete_and_restrict_24h':
      return 'Muted 24h';
    case 'flagged_review':
      return 'Flagged for review';
    case 'dry_run_would_restrict':
      return 'Dry run: restrict';
    case 'manual_unmute':
      return 'Unmuted';
    case 'manual_ban':
      return 'Banned';
    case 'manual_delete_mute':
      return 'Deleted & muted 24h';
    case 'manual_trust':
      return 'Trusted';
    default:
      return action;
  }
}

export function formatModerationActionReceipt(
  action: 'trust' | 'unmute' | 'delete_and_mute' | 'ban',
  response: {
    action?: Pick<TelegramModerationActionItem, 'deleted_message_ids'> | null;
    warnings?: ReadonlyArray<string>;
  } = {},
): { text: string; tone: 'ok' | 'warn' } {
  if (action === 'trust') return { text: 'User marked trusted.', tone: 'ok' };
  if (action === 'unmute') return { text: 'User unmuted.', tone: 'ok' };
  if (action === 'ban') return { text: 'User banned & blocked.', tone: 'ok' };

  const deletedCount = response.action?.deleted_message_ids?.length ?? 0;
  const warnings = response.warnings ?? [];
  const hasDeleteWarning = warnings.some((w) => w.startsWith('delete_'));
  if (hasDeleteWarning) {
    return {
      text: 'User muted for 24h (message delete failed).',
      tone: 'warn',
    };
  }
  if (deletedCount > 0) {
    return {
      text: `Deleted ${deletedCount} message${deletedCount === 1 ? '' : 's'} & muted user for 24h.`,
      tone: 'ok',
    };
  }
  return {
    text: 'User muted for 24h (no recent messages deleted).',
    tone: 'ok',
  };
}

export function telegramModerationKindLabel(kind: string): string {
  switch (kind) {
    case 'pii_redaction':
      return 'PII';
    case 'competitor_spam':
      return 'Anti-spam';
    case 'manual_action':
      return 'Manual';
    default:
      return kind;
  }
}

export function findLatestRevertableRestrictActionId(
  actions: ReadonlyArray<
    Pick<TelegramModerationActionItem, 'id' | 'action' | 'status' | 'chat_id'>
  >,
  currentChatId: number | null | undefined,
): number | undefined {
  if (currentChatId == null || !Number.isFinite(currentChatId)) return undefined;
  const match = actions.find(
    (item) =>
      item.chat_id === currentChatId &&
      item.status === 'applied' &&
      (item.action === 'delete_and_restrict_24h' || item.action === 'manual_delete_mute'),
  );
  return match?.id;
}

export function truncateModerationSnippet(text: string | null | undefined, maxLen = 180): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '(no text)';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function discordModerationActionLabel(
  action: string,
  status?: string,
  deletedCount?: number,
): string {
  const isTimeout =
    action === 'delete_and_timeout_24h' ||
    action === 'delete_thread_and_timeout_24h' ||
    action === 'manual_delete_timeout';
  if (isTimeout && status === 'failed') return 'Timeout failed';
  if (isTimeout && status === 'reverted') return 'Timeout reverted';
  if (
    (action === 'delete_and_timeout_24h' || action === 'manual_delete_timeout') &&
    status === 'applied' &&
    typeof deletedCount === 'number'
  ) {
    return deletedCount > 0 ? 'Deleted & timed out 24h' : 'Timed out 24h';
  }
  switch (action) {
    case 'delete_pii_notice':
      return 'PII redacted';
    case 'delete_and_timeout_24h':
      return 'Timed out 24h';
    case 'delete_thread_and_timeout_24h':
      return 'Thread deleted & timed out 24h';
    case 'flagged_review':
      return 'Flagged for review';
    case 'dry_run_would_timeout':
      return 'Dry run: timeout';
    case 'manual_unmute':
      return 'Unmuted';
    case 'manual_ban':
      return 'Banned';
    case 'manual_delete_timeout':
      return 'Deleted & timed out 24h';
    case 'manual_delete_thread':
      return 'Thread deleted';
    case 'manual_trust':
      return 'Trusted';
    default:
      return action;
  }
}

export function discordModerationKindLabel(kind: string): string {
  switch (kind) {
    case 'pii_redaction':
      return 'PII';
    case 'competitor_spam':
      return 'Anti-spam';
    case 'guard_only_thread':
      return 'Guard-only thread';
    case 'manual_action':
      return 'Manual';
    default:
      return kind;
  }
}

export function findLatestRevertableDiscordTimeoutActionId(
  actions: ReadonlyArray<
    Pick<DiscordModerationActionItem, 'id' | 'action' | 'status' | 'channel_id'>
  >,
  currentChannelId: string | null | undefined,
): number | undefined {
  const channelId = currentChannelId?.trim();
  if (!channelId) return undefined;
  const match = actions.find(
    (item) =>
      item.channel_id === channelId &&
      item.status === 'applied' &&
      (item.action === 'delete_and_timeout_24h' ||
        item.action === 'delete_thread_and_timeout_24h' ||
        item.action === 'manual_delete_timeout'),
  );
  return match?.id;
}

export function formatDiscordModerationActionReceipt(
  action: 'trust' | 'unmute' | 'delete_and_mute' | 'delete_thread' | 'ban',
  response: {
    action?: Pick<DiscordModerationActionItem, 'deleted_message_ids'> | null;
    warnings?: ReadonlyArray<string>;
  } = {},
): { text: string; tone: 'ok' | 'warn' } {
  if (action === 'trust') return { text: 'User marked trusted.', tone: 'ok' };
  if (action === 'unmute') return { text: 'User timeout removed.', tone: 'ok' };
  if (action === 'ban') return { text: 'User banned & blocked.', tone: 'ok' };
  if (action === 'delete_thread') return { text: 'Discord thread deleted.', tone: 'ok' };

  const deletedCount = response.action?.deleted_message_ids?.length ?? 0;
  const warnings = response.warnings ?? [];
  const hasDeleteWarning = warnings.some((w) => w.startsWith('delete_'));
  if (hasDeleteWarning) {
    return {
      text: 'User timed out for 24h (message delete failed).',
      tone: 'warn',
    };
  }
  if (deletedCount > 0) {
    return {
      text: `Deleted ${deletedCount} message${deletedCount === 1 ? '' : 's'} & timed out user for 24h.`,
      tone: 'ok',
    };
  }
  return {
    text: 'User timed out for 24h (no recent messages deleted).',
    tone: 'ok',
  };
}

export async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & {
    error?: string | { code?: string; message?: string; detail?: { safety_flags?: unknown } };
    message?: string;
    code?: string;
  };
  if (!res.ok) {
    const nestedError = body.error && typeof body.error === 'object' ? body.error : undefined;
    const nestedErrorMessage =
      nestedError && typeof nestedError.message === 'string' ? nestedError.message : undefined;
    const safetyFlags = Array.isArray(nestedError?.detail?.safety_flags)
      ? nestedError.detail.safety_flags.filter((f): f is string => typeof f === 'string')
      : [];
    const flatError = typeof body.error === 'string' ? body.error : undefined;
    const baseMessage =
      body.message ||
      nestedErrorMessage ||
      flatError ||
      (res.status === 401
        ? 'Your session has expired. Sign in again.'
        : res.status === 403
          ? 'You do not have permission to perform this action.'
          : res.status === 404
            ? 'This item is no longer available.'
            : res.status === 413
              ? 'Email and attachments exceed the size limit.'
              : res.status === 429
                ? 'Arcops is receiving too many requests. Try again shortly.'
                : 'Arcops could not complete this request. Try again.');
    const message =
      safetyFlags.length > 0 ? `${baseMessage} (${safetyFlags.join(', ')})` : baseMessage;
    throw new Error(message);
  }
  return body;
}
