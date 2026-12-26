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
export type InboxChannel = 'email' | 'telegram';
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

export type InboxThread = {
  id: number;
  site_id: number;
  channel?: InboxChannel;
  visibility?: InboxVisibility;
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

export type InboxCustomerContext = {
  channel?: InboxChannel;
  visibility?: InboxVisibility;
  tg_verified?: boolean | null;
  tg_user_id?: number | null;
  tg_username?: string | null;
  customer_matched?: boolean;
  product_user_id?: number | null;
  counterparty_email: string | null;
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
  if (channel === 'telegram') {
    return visibility === 'public_group' ? 'TG · Public Group' : 'TG · DM';
  }
  return 'Email';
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
  const tgHandle = formatTelegramHandle(thread.tg_username, thread.tg_user_id);
  return tgHandle ?? 'Unknown sender';
}

export function statusLabel(status: InboxStatus): string {
  if (status === 'open') return 'Needs reply';
  if (status === 'waiting') return 'Waiting on customer';
  if (status === 'closed') return 'Resolved';
  return 'Snoozed';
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
