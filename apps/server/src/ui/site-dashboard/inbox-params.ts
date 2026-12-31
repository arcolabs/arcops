export const INBOX_STATUSES = [
  'open',
  'waiting',
  'snoozed',
  'closed',
  'spam',
  'moderation',
  'all',
] as const;
export type InboxStatusFilter = (typeof INBOX_STATUSES)[number];

export const INBOX_CHANNELS = ['all', 'email', 'telegram', 'discord', 'web_widget'] as const;
export type InboxChannelSearchFilter = (typeof INBOX_CHANNELS)[number];

export const INBOX_FOCUS_MODES = ['draft'] as const;
export type InboxFocusMode = (typeof INBOX_FOCUS_MODES)[number];

export function positiveIntParam(value: unknown): number | undefined {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function inboxStatusParam(value: unknown): InboxStatusFilter | undefined {
  return typeof value === 'string' && INBOX_STATUSES.includes(value as InboxStatusFilter)
    ? (value as InboxStatusFilter)
    : undefined;
}

export function inboxChannelParam(value: unknown): InboxChannelSearchFilter | undefined {
  return typeof value === 'string' && INBOX_CHANNELS.includes(value as InboxChannelSearchFilter)
    ? (value as InboxChannelSearchFilter)
    : undefined;
}

export function inboxFocusParam(value: unknown): InboxFocusMode | undefined {
  return typeof value === 'string' && INBOX_FOCUS_MODES.includes(value as InboxFocusMode)
    ? (value as InboxFocusMode)
    : undefined;
}
