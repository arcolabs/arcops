import { useMemo, useState } from 'react';
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { ShieldCheckIcon } from '@phosphor-icons/react';

import {
  discordModerationActionLabel,
  discordModerationKindLabel,
  formatDiscordModerationActionReceipt,
  formatModerationActionReceipt,
  readJson,
  telegramModerationActionLabel,
  telegramModerationKindLabel,
  type InboxChannelFilter,
  type InboxSiteSummary,
} from '@/ui/inbox';
import {
  siteDiscordModerationQueryOptions,
  siteTelegramModerationQueryOptions,
} from '@/ui/query-options';
import {
  filterModerationActions,
  filterModerationOverrides,
  isActionRevertableMute,
  mergeModerationActions,
  mergeModerationOverrides,
  type ModerationKindFilter,
  type ModerationPlatform,
  type UnifiedModerationActionRow,
  type UnifiedModerationOverrideRow,
} from './community-moderation-console-state';

type ConsoleTab = 'log' | 'overrides';

const KIND_FILTERS: ReadonlyArray<{ value: ModerationKindFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'competitor_spam', label: 'Anti-spam' },
  { value: 'pii_redaction', label: 'PII' },
  { value: 'guard_only_thread', label: 'Guard-only' },
  { value: 'manual_action', label: 'Manual' },
];

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function actionToneClass(action: string, status: string): string {
  if (status === 'failed' || action === 'manual_ban') return 'is-blocked';
  if (action === 'manual_trust' || action === 'manual_unmute') return 'is-trusted';
  if (
    status === 'reverted' ||
    action === 'flagged_review' ||
    action === 'dry_run_would_restrict' ||
    action === 'dry_run_would_timeout' ||
    action === 'delete_pii_notice'
  ) {
    return 'is-warn';
  }
  return 'is-blocked';
}

export function CommunityModerationConsole({
  workspaceId,
  sites,
  selectedSiteId,
  activeChannel,
  searchQuery,
  onOpenThread,
  onOpenConnectApps,
}: {
  workspaceId: string;
  sites: ReadonlyArray<InboxSiteSummary>;
  selectedSiteId: number | 'all';
  activeChannel: InboxChannelFilter;
  searchQuery: string;
  onOpenThread?: (threadId: number, siteId: number) => void;
  onOpenConnectApps?: (slug: 'telegram' | 'discord', targetSiteId?: number) => void;
}) {
  const queryClient = useQueryClient();
  const [subTab, setSubTab] = useState<ConsoleTab>('log');
  const [kindFilter, setKindFilter] = useState<ModerationKindFilter>('all');
  const [confirmBanKey, setConfirmBanKey] = useState<string | null>(null);
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    text: string;
    tone: 'ok' | 'warn' | 'error';
  } | null>(null);

  const targetSites = useMemo(
    () => (selectedSiteId === 'all' ? sites : sites.filter((s) => s.id === selectedSiteId)),
    [sites, selectedSiteId],
  );

  const fetchTelegram = activeChannel !== 'discord' && activeChannel !== 'email';
  const fetchDiscord = activeChannel !== 'telegram' && activeChannel !== 'email';

  const tgQueries = useQueries({
    queries: fetchTelegram
      ? targetSites.map((s) => ({
          ...siteTelegramModerationQueryOptions(workspaceId, s.id, 200),
          enabled: Boolean(workspaceId && s.id > 0),
          retry: false,
        }))
      : [],
  });

  const dcQueries = useQueries({
    queries: fetchDiscord
      ? targetSites.map((s) => ({
          ...siteDiscordModerationQueryOptions(workspaceId, s.id, 200),
          enabled: Boolean(workspaceId && s.id > 0),
          retry: false,
        }))
      : [],
  });

  const isLoading =
    (fetchTelegram && tgQueries.some((q) => q.isPending)) ||
    (fetchDiscord && dcQueries.some((q) => q.isPending));
  const firstError =
    tgQueries.find((q) => q.isError)?.error ?? dcQueries.find((q) => q.isError)?.error ?? null;

  const allActions = useMemo(() => {
    const telegramBatches = fetchTelegram
      ? targetSites.map((s, idx) => ({
          siteId: s.id,
          siteName: s.name,
          siteDomain: s.domain,
          items: tgQueries[idx]?.data?.actions ?? [],
        }))
      : [];
    const discordBatches = fetchDiscord
      ? targetSites.map((s, idx) => ({
          siteId: s.id,
          siteName: s.name,
          siteDomain: s.domain,
          items: dcQueries[idx]?.data?.actions ?? [],
        }))
      : [];
    return mergeModerationActions({ telegram: telegramBatches, discord: discordBatches });
  }, [fetchTelegram, fetchDiscord, targetSites, tgQueries, dcQueries]);

  const allOverrides = useMemo(() => {
    const telegramBatches = fetchTelegram
      ? targetSites.map((s, idx) => ({
          siteId: s.id,
          siteName: s.name,
          siteDomain: s.domain,
          items: tgQueries[idx]?.data?.overrides ?? [],
        }))
      : [];
    const discordBatches = fetchDiscord
      ? targetSites.map((s, idx) => ({
          siteId: s.id,
          siteName: s.name,
          siteDomain: s.domain,
          items: dcQueries[idx]?.data?.overrides ?? [],
        }))
      : [];
    return mergeModerationOverrides({ telegram: telegramBatches, discord: discordBatches });
  }, [fetchTelegram, fetchDiscord, targetSites, tgQueries, dcQueries]);

  const overrideByUser = useMemo(() => {
    const map = new Map<string, UnifiedModerationOverrideRow>();
    for (const ov of allOverrides) {
      map.set(`${ov.platform}:${ov.siteId}:${ov.userId}`, ov);
    }
    return map;
  }, [allOverrides]);

  const filteredActions = useMemo(
    () =>
      filterModerationActions(allActions, {
        channel: activeChannel,
        kind: kindFilter,
        search: searchQuery,
      }),
    [allActions, activeChannel, kindFilter, searchQuery],
  );

  const filteredOverrides = useMemo(
    () => filterModerationOverrides(allOverrides, { channel: activeChannel, search: searchQuery }),
    [allOverrides, activeChannel, searchQuery],
  );

  const invalidateAll = async (siteId: number, platform: ModerationPlatform) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'site', siteId, platform, 'moderation'],
      }),
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'inbox'],
      }),
    ]);
  };

  const runAction = useMutation({
    mutationFn: async (input: {
      row: UnifiedModerationActionRow;
      action: 'trust' | 'unmute' | 'ban';
    }) => {
      const { row, action } = input;
      if (row.platform === 'telegram') {
        const body: Record<string, unknown> = {
          action,
          tg_user_id: Number(row.userId),
          tg_username: row.username,
        };
        if (row.botId != null) body.bot_id = row.botId;
        if (action !== 'trust') {
          const chatId = Number(row.chatOrChannelId);
          if (Number.isSafeInteger(chatId) && chatId !== 0) body.chat_id = chatId;
        }
        if (row.threadId != null) body.thread_id = row.threadId;
        if (action === 'unmute' && isActionRevertableMute(row)) body.revert_action_id = row.id;
        const res = await fetch(`/api/sites/${row.siteId}/telegram/moderation/actions`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return readJson<{
          action?: { deleted_message_ids: number[] } | null;
          warnings?: string[];
        }>(res);
      }
      const body: Record<string, unknown> = {
        action,
        discord_user_id: row.userId,
        discord_username: row.username,
      };
      if (row.botId != null) body.bot_id = row.botId;
      if (action !== 'trust' && row.chatOrChannelId) body.channel_id = row.chatOrChannelId;
      if (row.threadId != null) body.thread_id = row.threadId;
      if (action === 'unmute' && isActionRevertableMute(row)) body.revert_action_id = row.id;
      const res = await fetch(`/api/sites/${row.siteId}/discord/moderation/actions`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return readJson<{
        action?: { deleted_message_ids: string[] } | null;
        warnings?: string[];
      }>(res);
    },
    onSuccess: async (data, vars) => {
      setConfirmBanKey(null);
      if (vars.row.platform === 'telegram') {
        const receipt = formatModerationActionReceipt(
          vars.action,
          data as {
            action?: { deleted_message_ids: number[] } | null;
            warnings?: string[];
          },
        );
        setFeedback(receipt);
      } else {
        const receipt = formatDiscordModerationActionReceipt(
          vars.action,
          data as {
            action?: { deleted_message_ids: string[] } | null;
            warnings?: string[];
          },
        );
        setFeedback(receipt);
      }
      await invalidateAll(vars.row.siteId, vars.row.platform);
    },
    onError: (err) => {
      setFeedback({
        text: err instanceof Error ? err.message : 'Moderation action failed.',
        tone: 'error',
      });
    },
  });

  const trustOverrideRow = useMutation({
    mutationFn: async (ov: UnifiedModerationOverrideRow) => {
      const url =
        ov.platform === 'telegram'
          ? `/api/sites/${ov.siteId}/telegram/moderation/actions`
          : `/api/sites/${ov.siteId}/discord/moderation/actions`;
      const body =
        ov.platform === 'telegram'
          ? { action: 'trust', tg_user_id: Number(ov.userId), tg_username: ov.username }
          : { action: 'trust', discord_user_id: ov.userId, discord_username: ov.username };
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return readJson(res);
    },
    onSuccess: async (_, ov) => {
      setFeedback({ text: 'User marked trusted.', tone: 'ok' });
      await invalidateAll(ov.siteId, ov.platform);
    },
    onError: (err) => {
      setFeedback({
        text: err instanceof Error ? err.message : 'Could not update override.',
        tone: 'error',
      });
    },
  });

  const removeOverride = useMutation({
    mutationFn: async (ov: UnifiedModerationOverrideRow) => {
      const url =
        ov.platform === 'telegram'
          ? `/api/sites/${ov.siteId}/telegram/moderation/actions?tg_user_id=${encodeURIComponent(ov.userId)}`
          : `/api/sites/${ov.siteId}/discord/moderation/actions?discord_user_id=${encodeURIComponent(ov.userId)}`;
      const res = await fetch(url, {
        method: 'DELETE',
        credentials: 'include',
      });
      return readJson<{ ok: boolean; removed: boolean }>(res);
    },
    onSuccess: async (_, ov) => {
      setConfirmRemoveKey(null);
      setFeedback({
        text: `Removed ${ov.override} override for ${ov.username ? `@${ov.username}` : ov.userId}.`,
        tone: 'ok',
      });
      await invalidateAll(ov.siteId, ov.platform);
    },
    onError: (err) => {
      setFeedback({
        text: err instanceof Error ? err.message : 'Could not remove override.',
        tone: 'error',
      });
    },
  });

  const defaultConfigSiteId = selectedSiteId === 'all' ? targetSites[0]?.id : selectedSiteId;
  const busy = runAction.isPending || removeOverride.isPending || trustOverrideRow.isPending;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '12px 16px',
        overflowY: 'auto',
        flex: '1 1 auto',
        minHeight: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`mika-gmail-product-filter-btn${subTab === 'log' ? ' is-active' : ''}`}
            onClick={() => setSubTab('log')}
          >
            Activity Log ({filteredActions.length})
          </button>
          <button
            type="button"
            className={`mika-gmail-product-filter-btn${subTab === 'overrides' ? ' is-active' : ''}`}
            onClick={() => setSubTab('overrides')}
          >
            Whitelist &amp; Blocklist ({filteredOverrides.length})
          </button>
        </div>

        {subTab === 'log' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            {KIND_FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                className={`mika-gmail-product-filter-btn${kindFilter === f.value ? ' is-active' : ''}`}
                onClick={() => setKindFilter(f.value)}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          style={{
            padding: '8px 12px',
            borderRadius: 10,
            fontSize: 12.5,
            background:
              feedback.tone === 'ok' ? '#ecfdf5' : feedback.tone === 'warn' ? '#fffbeb' : '#fef2f2',
            border: `1px solid ${
              feedback.tone === 'ok' ? '#a7f3d0' : feedback.tone === 'warn' ? '#fde68a' : '#fecaca'
            }`,
            color:
              feedback.tone === 'ok' ? '#065f46' : feedback.tone === 'warn' ? '#92400e' : '#991b1b',
          }}
        >
          {feedback.text}
        </div>
      )}

      {firstError && (
        <p className="arcops-v1-inline-error" role="alert">
          {firstError instanceof Error ? firstError.message : 'Could not load moderation records.'}
        </p>
      )}

      {activeChannel === 'email' ? (
        <div
          className="arcops-v1-tier-card"
          style={{ fontSize: 13, color: 'oklch(45% 0.01 260)', padding: 18 }}
        >
          Community moderation covers <strong>Telegram</strong> and <strong>Discord</strong> public
          groups and channels. Switch the channel filter to <strong>All</strong>,{' '}
          <strong>Telegram</strong>, or <strong>Discord</strong> to review events.
        </div>
      ) : isLoading ? (
        <div
          className="arcops-v1-tier-card"
          style={{ fontSize: 13, color: 'oklch(45% 0.01 260)', padding: 18 }}
        >
          Loading moderation records…
        </div>
      ) : subTab === 'log' ? (
        filteredActions.length === 0 ? (
          <div
            className="arcops-v1-tier-card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: 10,
              padding: 20,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <ShieldCheckIcon size={16} aria-hidden="true" />
              <span>No moderation events yet</span>
            </div>
            <div style={{ fontSize: 12.5, color: 'oklch(46% 0.01 260)', lineHeight: 1.5 }}>
              Automatic PII redactions, anti-spam actions, dry-run matches, and manual unmute/ban
              decisions for Telegram and Discord appear here — including actions where no inbox
              thread was created.
            </div>
            {onOpenConnectApps && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="mika-tg-mod-btn"
                  onClick={() => onOpenConnectApps('telegram', defaultConfigSiteId)}
                >
                  Configure Telegram Policy
                </button>
                <button
                  type="button"
                  className="mika-tg-mod-btn"
                  onClick={() => onOpenConnectApps('discord', defaultConfigSiteId)}
                >
                  Configure Discord Policy
                </button>
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {filteredActions.map((row) => {
              const userOverride = overrideByUser.get(
                `${row.platform}:${row.siteId}:${row.userId}`,
              );
              const isTrusted = userOverride?.override === 'trusted';
              const hasValidTargetChannel =
                row.platform === 'telegram'
                  ? Number.isSafeInteger(Number(row.chatOrChannelId)) &&
                    Number(row.chatOrChannelId) !== 0
                  : Boolean(row.chatOrChannelId.trim());
              const canUnmute =
                isActionRevertableMute(row) && row.botId != null && hasValidTargetChannel;
              const canBan = row.botId != null && hasValidTargetChannel;
              const actionLabel =
                row.platform === 'telegram'
                  ? telegramModerationActionLabel(row.action, row.status, row.deletedCount)
                  : discordModerationActionLabel(row.action, row.status, row.deletedCount);
              const kindLabel =
                row.platform === 'telegram'
                  ? telegramModerationKindLabel(row.kind)
                  : discordModerationKindLabel(row.kind);
              const userLabel = row.username ? `@${row.username}` : row.userId;

              return (
                <div
                  key={row.key}
                  className="arcops-v1-tier-card"
                  style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 14px' }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
                    >
                      <span
                        style={{
                          padding: '1px 7px',
                          borderRadius: 999,
                          fontSize: 11,
                          fontWeight: 600,
                          background: row.platform === 'discord' ? '#eef2ff' : '#eff6ff',
                          color: row.platform === 'discord' ? '#4338ca' : '#1d4ed8',
                        }}
                      >
                        {row.platform === 'discord' ? 'Discord' : 'TG'}
                      </span>
                      {selectedSiteId === 'all' && (
                        <span
                          style={{
                            padding: '1px 7px',
                            borderRadius: 999,
                            fontSize: 11,
                            background: '#f1f5f9',
                            color: '#334155',
                          }}
                        >
                          {row.siteName}
                        </span>
                      )}
                      <span className="mika-tg-mod-kind">{kindLabel}</span>
                      <span
                        className={`mika-tg-mod-badge ${actionToneClass(row.action, row.status)}`}
                      >
                        {actionLabel}
                      </span>
                      <strong style={{ fontSize: 12.5 }}>{userLabel}</strong>
                      <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
                        <code>{row.userId}</code>
                      </span>
                      {userOverride && (
                        <span
                          className={`mika-tg-mod-badge ${isTrusted ? 'is-trusted' : 'is-blocked'}`}
                        >
                          {isTrusted ? 'Trusted' : 'Blocked'}
                        </span>
                      )}
                    </div>

                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
                    >
                      {confirmBanKey === row.key ? (
                        <>
                          <button
                            type="button"
                            className="mika-tg-mod-btn is-danger"
                            disabled={busy}
                            onClick={() => runAction.mutate({ row, action: 'ban' })}
                          >
                            Confirm Ban
                          </button>
                          <button
                            type="button"
                            className="mika-tg-mod-btn"
                            disabled={busy}
                            onClick={() => setConfirmBanKey(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <>
                          {row.threadId != null && onOpenThread && (
                            <button
                              type="button"
                              className="mika-tg-mod-btn"
                              onClick={() => onOpenThread(row.threadId!, row.siteId)}
                            >
                              Open Thread
                            </button>
                          )}
                          {!isTrusted && (
                            <button
                              type="button"
                              className="mika-tg-mod-btn"
                              disabled={busy}
                              onClick={() => runAction.mutate({ row, action: 'trust' })}
                            >
                              Trust
                            </button>
                          )}
                          {canUnmute && (
                            <button
                              type="button"
                              className="mika-tg-mod-btn"
                              disabled={busy}
                              onClick={() => runAction.mutate({ row, action: 'unmute' })}
                            >
                              Unmute
                            </button>
                          )}
                          {canBan && (
                            <button
                              type="button"
                              className="mika-tg-mod-btn is-danger"
                              disabled={busy}
                              onClick={() => setConfirmBanKey(row.key)}
                            >
                              Ban
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      flexWrap: 'wrap',
                      fontSize: 12,
                      color: 'oklch(46% 0.01 260)',
                    }}
                  >
                    <span>{formatShortTime(row.createdAt)}</span>
                    <span>
                      {row.platform === 'discord' ? 'Channel' : 'Chat'}:{' '}
                      <code>{row.chatOrChannelId}</code>
                    </span>
                    {row.decisionIntent && (
                      <span>
                        Intent: <code>{row.decisionIntent}</code>
                        {typeof row.decisionConfidence === 'number'
                          ? ` (${Math.round(row.decisionConfidence * 100)}%)`
                          : ''}
                      </span>
                    )}
                    {row.deletedCount > 0 && <span>Deleted: {row.deletedCount}</span>}
                    {row.actorEmail && <span>By: {row.actorEmail}</span>}
                    {row.revertedByEmail && <span>Reverted by: {row.revertedByEmail}</span>}
                    {row.reason && <span>· {row.reason}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : filteredOverrides.length === 0 ? (
        <div
          className="arcops-v1-tier-card"
          style={{ fontSize: 13, color: 'oklch(45% 0.01 260)', padding: 18 }}
        >
          No trusted or blocked user overrides yet.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 12, color: 'oklch(48% 0.01 260)', padding: '0 2px' }}>
            Site-wide overrides apply across all groups and channels for each product. Removing an
            override clears the Arcops rule without changing existing platform bans.
          </div>
          {filteredOverrides.map((ov) => (
            <div
              key={ov.key}
              className="arcops-v1-tier-card"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
                padding: '10px 14px',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span
                    style={{
                      padding: '1px 7px',
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 600,
                      background: ov.platform === 'discord' ? '#eef2ff' : '#eff6ff',
                      color: ov.platform === 'discord' ? '#4338ca' : '#1d4ed8',
                    }}
                  >
                    {ov.platform === 'discord' ? 'Discord' : 'TG'}
                  </span>
                  {selectedSiteId === 'all' && (
                    <span
                      style={{
                        padding: '1px 7px',
                        borderRadius: 999,
                        fontSize: 11,
                        background: '#f1f5f9',
                        color: '#334155',
                      }}
                    >
                      {ov.siteName}
                    </span>
                  )}
                  <span
                    className={`mika-tg-mod-badge ${ov.override === 'trusted' ? 'is-trusted' : 'is-blocked'}`}
                  >
                    {ov.override === 'trusted' ? 'Trusted' : 'Blocked'}
                  </span>
                  <strong style={{ fontSize: 12.5 }}>
                    {ov.username ? `@${ov.username}` : ov.userId}
                  </strong>
                  <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
                    <code>{ov.userId}</code>
                  </span>
                </div>
                <div style={{ fontSize: 12, color: 'oklch(46% 0.01 260)' }}>
                  Updated {formatShortTime(ov.updatedAt)}
                  {ov.createdByEmail ? ` · By ${ov.createdByEmail}` : ''}
                  {ov.reason ? ` · ${ov.reason}` : ''}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {confirmRemoveKey === ov.key ? (
                  <>
                    <button
                      type="button"
                      className="mika-tg-mod-btn is-danger"
                      disabled={busy}
                      onClick={() => removeOverride.mutate(ov)}
                    >
                      Confirm Remove
                    </button>
                    <button
                      type="button"
                      className="mika-tg-mod-btn"
                      disabled={busy}
                      onClick={() => setConfirmRemoveKey(null)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    {ov.override === 'blocked' && (
                      <button
                        type="button"
                        className="mika-tg-mod-btn"
                        disabled={busy}
                        onClick={() => trustOverrideRow.mutate(ov)}
                      >
                        Trust
                      </button>
                    )}
                    <button
                      type="button"
                      className="mika-tg-mod-btn"
                      disabled={busy}
                      onClick={() => setConfirmRemoveKey(ov.key)}
                    >
                      Remove
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
