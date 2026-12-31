import type {
  DiscordModerationActionRecord,
  DiscordModerationOverrideRecord,
  TelegramModerationActionRecord,
  TelegramModerationOverrideRecord,
} from '@/ui/query-options';

export type ModerationPlatform = 'telegram' | 'discord';
export type ModerationKindFilter =
  | 'all'
  | 'competitor_spam'
  | 'pii_redaction'
  | 'guard_only_thread'
  | 'manual_action';

export interface UnifiedModerationActionRow {
  key: string;
  platform: ModerationPlatform;
  id: number;
  siteId: number;
  siteName: string;
  siteDomain: string;
  botId: number | null;
  chatOrChannelId: string;
  threadId: number | null;
  userId: string;
  username: string | null;
  kind: string;
  action: string;
  status: string;
  deletedCount: number;
  decisionIntent: string | null;
  decisionConfidence: number | null;
  reason: string | null;
  actorEmail: string | null;
  revertedAt: string | null;
  revertedByEmail: string | null;
  createdAt: string;
}

export interface UnifiedModerationOverrideRow {
  key: string;
  platform: ModerationPlatform;
  id: number;
  siteId: number;
  siteName: string;
  siteDomain: string;
  userId: string;
  username: string | null;
  override: 'trusted' | 'blocked';
  reason: string | null;
  createdByEmail: string | null;
  updatedAt: string;
}

const TG_REVERTABLE_MUTE_ACTIONS = new Set(['delete_and_restrict_24h', 'manual_delete_mute']);
const DC_REVERTABLE_TIMEOUT_ACTIONS = new Set(['delete_and_timeout_24h', 'manual_delete_timeout']);

export function isActionRevertableMute(
  row: Pick<UnifiedModerationActionRow, 'platform' | 'action' | 'status'>,
): boolean {
  if (row.status !== 'applied') return false;
  return row.platform === 'telegram'
    ? TG_REVERTABLE_MUTE_ACTIONS.has(row.action)
    : DC_REVERTABLE_TIMEOUT_ACTIONS.has(row.action);
}

export function mergeModerationActions(input: {
  telegram: ReadonlyArray<{
    siteId: number;
    siteName: string;
    siteDomain: string;
    items: ReadonlyArray<TelegramModerationActionRecord>;
  }>;
  discord: ReadonlyArray<{
    siteId: number;
    siteName: string;
    siteDomain: string;
    items: ReadonlyArray<DiscordModerationActionRecord>;
  }>;
}): UnifiedModerationActionRow[] {
  const rows: UnifiedModerationActionRow[] = [];

  for (const batch of input.telegram) {
    for (const item of batch.items) {
      rows.push({
        key: `tg-${batch.siteId}-${item.id}`,
        platform: 'telegram',
        id: item.id,
        siteId: batch.siteId,
        siteName: batch.siteName,
        siteDomain: batch.siteDomain,
        botId: item.bot_id,
        chatOrChannelId: String(item.chat_id),
        threadId: item.thread_id,
        userId: String(item.tg_user_id),
        username: item.tg_username,
        kind: item.kind,
        action: item.action,
        status: item.status,
        deletedCount: item.deleted_message_ids.length,
        decisionIntent: item.decision_intent,
        decisionConfidence: item.decision_confidence,
        reason: item.reason,
        actorEmail: item.actor_email,
        revertedAt: item.reverted_at,
        revertedByEmail: item.reverted_by_email,
        createdAt: item.created_at,
      });
    }
  }

  for (const batch of input.discord) {
    for (const item of batch.items) {
      rows.push({
        key: `dc-${batch.siteId}-${item.id}`,
        platform: 'discord',
        id: item.id,
        siteId: batch.siteId,
        siteName: batch.siteName,
        siteDomain: batch.siteDomain,
        botId: item.bot_id,
        chatOrChannelId: item.channel_id,
        threadId: item.inbox_thread_id,
        userId: item.discord_user_id,
        username: item.discord_username,
        kind: item.kind,
        action: item.action,
        status: item.status,
        deletedCount: item.deleted_message_ids.length,
        decisionIntent: item.decision_intent,
        decisionConfidence: item.decision_confidence,
        reason: item.reason,
        actorEmail: item.actor_email,
        revertedAt: item.reverted_at,
        revertedByEmail: item.reverted_by_email,
        createdAt: item.created_at,
      });
    }
  }

  return rows.sort((a, b) => {
    const dt = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    if (dt !== 0) return dt;
    return b.id - a.id;
  });
}

export function filterModerationActions(
  rows: ReadonlyArray<UnifiedModerationActionRow>,
  filters: {
    channel: 'all' | 'email' | 'telegram' | 'discord' | 'web_widget';
    kind: ModerationKindFilter;
    search: string;
  },
): UnifiedModerationActionRow[] {
  const q = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.channel === 'telegram' && row.platform !== 'telegram') return false;
    if (filters.channel === 'discord' && row.platform !== 'discord') return false;
    if (filters.channel === 'email' || filters.channel === 'web_widget') return false;
    if (filters.kind !== 'all' && row.kind !== filters.kind) return false;
    if (!q) return true;
    const haystack = [
      row.platform,
      row.siteName,
      row.siteDomain,
      row.userId,
      row.username ?? '',
      row.chatOrChannelId,
      row.action,
      row.kind,
      row.decisionIntent ?? '',
      row.reason ?? '',
      row.actorEmail ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function mergeModerationOverrides(input: {
  telegram: ReadonlyArray<{
    siteId: number;
    siteName: string;
    siteDomain: string;
    items: ReadonlyArray<TelegramModerationOverrideRecord>;
  }>;
  discord: ReadonlyArray<{
    siteId: number;
    siteName: string;
    siteDomain: string;
    items: ReadonlyArray<DiscordModerationOverrideRecord>;
  }>;
}): UnifiedModerationOverrideRow[] {
  const rows: UnifiedModerationOverrideRow[] = [];

  for (const batch of input.telegram) {
    for (const item of batch.items) {
      rows.push({
        key: `tg-ov-${batch.siteId}-${item.id}`,
        platform: 'telegram',
        id: item.id,
        siteId: batch.siteId,
        siteName: batch.siteName,
        siteDomain: batch.siteDomain,
        userId: String(item.tg_user_id),
        username: item.tg_username,
        override: item.override,
        reason: item.reason,
        createdByEmail: item.created_by_email,
        updatedAt: item.updated_at,
      });
    }
  }

  for (const batch of input.discord) {
    for (const item of batch.items) {
      rows.push({
        key: `dc-ov-${batch.siteId}-${item.id}`,
        platform: 'discord',
        id: item.id,
        siteId: batch.siteId,
        siteName: batch.siteName,
        siteDomain: batch.siteDomain,
        userId: item.discord_user_id,
        username: item.discord_username,
        override: item.override,
        reason: item.reason,
        createdByEmail: item.created_by_email,
        updatedAt: item.updated_at,
      });
    }
  }

  return rows.sort((a, b) => {
    const dt = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    if (dt !== 0) return dt;
    return b.id - a.id;
  });
}

export function filterModerationOverrides(
  rows: ReadonlyArray<UnifiedModerationOverrideRow>,
  filters: {
    channel: 'all' | 'email' | 'telegram' | 'discord' | 'web_widget';
    search: string;
  },
): UnifiedModerationOverrideRow[] {
  const q = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.channel === 'telegram' && row.platform !== 'telegram') return false;
    if (filters.channel === 'discord' && row.platform !== 'discord') return false;
    if (filters.channel === 'email' || filters.channel === 'web_widget') return false;
    if (!q) return true;
    const haystack = [
      row.platform,
      row.siteName,
      row.siteDomain,
      row.userId,
      row.username ?? '',
      row.override,
      row.reason ?? '',
      row.createdByEmail ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}
