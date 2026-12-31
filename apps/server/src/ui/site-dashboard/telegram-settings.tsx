import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircleIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  ShieldCheckIcon,
  TelegramLogoIcon,
  TrashIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';

import { readJson } from '@/ui/inbox';
import {
  siteTelegramBotsQueryOptions,
  type TelegramBotPermissionsPayload,
  type TelegramBotPublic,
} from '@/ui/query-options';
import { CommunityModerationPolicy } from './community-moderation-policy';
import {
  AppActionButton,
  AppBanner,
  AppCopyButton,
  AppEmptyState,
  AppField,
  AppSection,
} from './connect-app-primitives';
import {
  formatTelegramIdList,
  formatTelegramTerms,
  isTelegramBotPermissionReportCurrent,
  parseTelegramIdListInput,
  parseTelegramTermsInput,
  telegramBotConfigVersion,
  telegramBotPrivacyReadyForGroups,
  validateTelegramTimingWindow,
} from './telegram-settings-state';

function sameNumberSet(raw: string, saved: readonly number[]): boolean {
  const parsed = raw
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parsed.some((p) => !/^-?\d+$/.test(p))) return false;
  const a = [...new Set(parsed.map((p) => Number(p)))].sort((x, y) => x - y);
  const b = [...new Set(saved)].sort((x, y) => x - y);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function TelegramSettings({
  workspaceId,
  siteId,
  siteDomain,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain?: string;
}) {
  const queryClient = useQueryClient();
  const botsQuery = useQuery({
    ...siteTelegramBotsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });

  const [showAddForm, setShowAddForm] = useState(false);
  const [editingBotId, setEditingBotId] = useState<number | null>(null);
  const [confirmDeleteBotId, setConfirmDeleteBotId] = useState<number | null>(null);
  const [confirmActivateBotId, setConfirmActivateBotId] = useState<number | null>(null);
  const [botToken, setBotToken] = useState('');
  const [ingestMode, setIngestMode] = useState<'webhook' | 'polling'>('webhook');
  const [allowedChatsInput, setAllowedChatsInput] = useState('');
  const [adminUsersInput, setAdminUsersInput] = useState('');
  const [forbiddenTermsInput, setForbiddenTermsInput] = useState('');
  const [debounceSecs, setDebounceSecs] = useState('45');
  const [maxHoldSecs, setMaxHoldSecs] = useState('120');
  const [permissionsByBot, setPermissionsByBot] = useState<
    Record<number, { version: string; report: TelegramBotPermissionsPayload }>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    text: string;
    tone: 'success' | 'warning';
  } | null>(null);

  const hasUnsavedPermissionChanges = (bot: TelegramBotPublic): boolean => {
    if (editingBotId !== bot.id) return false;
    return botToken.trim().length > 0 || !sameNumberSet(allowedChatsInput, bot.allowed_chat_ids);
  };

  const resetForm = () => {
    setShowAddForm(false);
    setEditingBotId(null);
    setBotToken('');
    setIngestMode('webhook');
    setAllowedChatsInput('');
    setAdminUsersInput('');
    setForbiddenTermsInput('');
    setDebounceSecs('45');
    setMaxHoldSecs('120');
    setFormError(null);
  };

  const beginEdit = (bot: TelegramBotPublic) => {
    setShowAddForm(false);
    setEditingBotId(bot.id);
    setConfirmDeleteBotId(null);
    setConfirmActivateBotId(null);
    setBotToken('');
    setIngestMode(bot.ingest_mode);
    setAllowedChatsInput(formatTelegramIdList(bot.allowed_chat_ids));
    setAdminUsersInput(formatTelegramIdList(bot.admin_tg_user_ids));
    setForbiddenTermsInput(formatTelegramTerms(bot.forbidden_terms));
    setDebounceSecs(String(bot.debounce_secs));
    setMaxHoldSecs(String(bot.max_hold_secs));
    setFormError(null);
    setStatusMessage(null);
  };

  const botsQueryKey = siteTelegramBotsQueryOptions(workspaceId, siteId).queryKey;
  const invalidateBots = () => queryClient.invalidateQueries({ queryKey: botsQueryKey });

  const checkPermissions = useMutation({
    mutationFn: async (vars: { botId: number; version: string }) =>
      fetch(`/api/sites/${siteId}/telegram/bots/${vars.botId}/permissions`, {
        method: 'GET',
        credentials: 'include',
      }).then((res) => readJson<TelegramBotPermissionsPayload>(res)),
    onSuccess: (data, vars) => {
      const latestBots = queryClient.getQueryData<{ bots: TelegramBotPublic[] }>(
        botsQueryKey,
      )?.bots;
      const latestBot = latestBots?.find((b) => b.id === vars.botId);
      if (
        !latestBot ||
        telegramBotConfigVersion(latestBot) !== vars.version ||
        data.bot_id !== vars.botId
      ) {
        return;
      }
      setFormError(null);
      setPermissionsByBot((prev) => ({
        ...prev,
        [vars.botId]: { version: vars.version, report: data },
      }));
      if (data.chats.length === 0) {
        setStatusMessage({
          text: `Not checked yet - save at least one negative group Chat ID for @${data.bot_username || data.bot_uid} before checking permissions.`,
          tone: 'warning',
        });
      } else if (data.all_ok) {
        setStatusMessage({
          text: `Permission check passed for @${data.bot_username || data.bot_uid}.`,
          tone: 'success',
        });
      } else {
        setStatusMessage({
          text: `Some groups are missing required permissions for @${data.bot_username || data.bot_uid}.`,
          tone: 'warning',
        });
      }
    },
    onError: (err) => {
      setFormError(
        err instanceof Error ? err.message : 'Could not check Telegram bot permissions.',
      );
    },
  });

  const saveBot = useMutation({
    mutationFn: async () => {
      const parsedAllowed = parseTelegramIdListInput(allowedChatsInput, 'Allowed chat IDs');
      const parsedAdmins = parseTelegramIdListInput(adminUsersInput, 'Admin TG user IDs');
      const parsedTerms = parseTelegramTermsInput(forbiddenTermsInput);
      const parsedDebounce = Number(debounceSecs.trim() || '45');
      const parsedMaxHold = Number(maxHoldSecs.trim() || '120');
      validateTelegramTimingWindow(parsedDebounce, parsedMaxHold);

      if (editingBotId !== null) {
        const payload: Record<string, unknown> = {
          ingest_mode: ingestMode,
          allowed_chat_ids: parsedAllowed,
          admin_tg_user_ids: parsedAdmins,
          forbidden_terms: parsedTerms,
          debounce_secs: parsedDebounce,
          max_hold_secs: parsedMaxHold,
        };
        if (botToken.trim()) payload.bot_token = botToken.trim();
        return fetch(`/api/sites/${siteId}/telegram/bots/${editingBotId}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).then((res) => readJson<{ bot: TelegramBotPublic }>(res));
      }

      if (!botToken.trim()) {
        throw new Error('Telegram bot token from @BotFather is required.');
      }
      return fetch(`/api/sites/${siteId}/telegram/bots`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bot_token: botToken.trim(),
          ingest_mode: ingestMode,
          allowed_chat_ids: parsedAllowed,
          admin_tg_user_ids: parsedAdmins,
          forbidden_terms: parsedTerms,
          debounce_secs: parsedDebounce,
          max_hold_secs: parsedMaxHold,
        }),
      }).then((res) => readJson<{ bot: TelegramBotPublic }>(res));
    },
    onSuccess: async (res) => {
      const wasEdit = editingBotId !== null;
      if (wasEdit) {
        setPermissionsByBot((prev) => {
          if (!(res.bot.id in prev)) return prev;
          const next = { ...prev };
          delete next[res.bot.id];
          return next;
        });
      }
      setStatusMessage({
        text: wasEdit
          ? `Updated @${res.bot.bot_username || res.bot.bot_uid}.`
          : `Added @${res.bot.bot_username || res.bot.bot_uid} (starts paused for safe cutover).`,
        tone: 'success',
      });
      resetForm();
      await invalidateBots();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Failed to save Telegram bot.');
    },
  });

  const toggleActive = useMutation({
    mutationFn: async (input: { bot: TelegramBotPublic; active: boolean }) =>
      fetch(`/api/sites/${siteId}/telegram/bots/${input.bot.id}/activate`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          active: input.active,
          ingest_mode: input.bot.ingest_mode,
          for_public_groups: input.bot.allowed_chat_ids.some((id) => id < 0),
        }),
      }).then((res) =>
        readJson<{ ok: boolean; bot: TelegramBotPublic; webhook_url?: string }>(res),
      ),
    onSuccess: async (res, vars) => {
      setFormError(null);
      setConfirmActivateBotId(null);
      setStatusMessage({
        text: vars.active
          ? `Activated @${res.bot.bot_username || res.bot.bot_uid}${res.webhook_url ? ` (${res.webhook_url})` : ` (${res.bot.ingest_mode})`}.`
          : `Paused @${res.bot.bot_username || res.bot.bot_uid}.`,
        tone: 'success',
      });
      await invalidateBots();
    },
    onError: (err) => {
      setConfirmActivateBotId(null);
      setFormError(err instanceof Error ? err.message : 'Could not update bot state.');
    },
  });

  const deleteBot = useMutation({
    mutationFn: async (botId: number) =>
      fetch(`/api/sites/${siteId}/telegram/bots/${botId}`, {
        method: 'DELETE',
        credentials: 'include',
      }).then((res) => readJson<{ ok: boolean }>(res)),
    onSuccess: async (_, botId) => {
      setFormError(null);
      setConfirmDeleteBotId(null);
      setConfirmActivateBotId(null);
      setPermissionsByBot((prev) => {
        if (!(botId in prev)) return prev;
        const next = { ...prev };
        delete next[botId];
        return next;
      });
      if (editingBotId === botId) resetForm();
      setStatusMessage({ text: 'Removed Telegram bot configuration.', tone: 'success' });
      await invalidateBots();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Failed to delete Telegram bot.');
    },
  });

  if (botsQuery.isPending) {
    return (
      <div aria-busy="true" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <span className="skeleton" />
        <span className="skeleton" />
      </div>
    );
  }

  const bots = botsQuery.data?.bots ?? [];
  const formOpen = showAddForm || editingBotId !== null;
  const isEmpty = bots.length === 0 && !formOpen;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {statusMessage && <AppBanner tone={statusMessage.tone}>{statusMessage.text}</AppBanner>}

      {(formError || botsQuery.isError) && (
        <AppBanner tone="error">
          {formError ||
            (botsQuery.error instanceof Error
              ? botsQuery.error.message
              : 'Could not load Telegram bots.')}
        </AppBanner>
      )}

      {isEmpty && (
        <AppEmptyState
          icon={<TelegramLogoIcon size={24} />}
          title="No Telegram bot connected yet"
          description={`Connect a Telegram bot from @BotFather to handle DMs, public groups, and moderation for ${siteDomain || 'this product'}. New bots start paused for a safe zero-409 cutover.`}
          action={
            <AppActionButton
              variant="primary"
              size="md"
              onClick={() => {
                resetForm();
                setShowAddForm(true);
              }}
            >
              <PlusIcon size={14} weight="bold" aria-hidden="true" />
              <span>Add Telegram Bot</span>
            </AppActionButton>
          }
        />
      )}

      {bots.map((bot) => {
        const privacy = telegramBotPrivacyReadyForGroups(bot);
        const isActive = bot.status === 'active';
        const configVersion = telegramBotConfigVersion(bot);
        const permEntry = permissionsByBot[bot.id];
        const permReport = isTelegramBotPermissionReportCurrent(permEntry, configVersion)
          ? permEntry!.report
          : null;
        const permEmpty = Boolean(permReport && permReport.chats.length === 0);
        const permPassed = Boolean(permReport && !permEmpty && permReport.all_ok);
        const botHasUnsaved = hasUnsavedPermissionChanges(bot);
        const webhookFullUrl =
          typeof window !== 'undefined' && bot.webhook_path.startsWith('/')
            ? `${window.location.origin}${bot.webhook_path}`
            : bot.webhook_path;
        const isConfirmingActivate = confirmActivateBotId === bot.id;

        return (
          <AppSection
            key={bot.id}
            title={
              <span
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
              >
                <span>{bot.bot_username ? `@${bot.bot_username}` : `Bot ${bot.bot_uid}`}</span>
                <span
                  style={{
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 11.5,
                    fontWeight: 600,
                    background: isActive
                      ? 'oklch(94% 0.04 155)'
                      : bot.status === 'error'
                        ? 'oklch(94% 0.04 25)'
                        : 'oklch(93% 0.005 260)',
                    color: isActive
                      ? 'oklch(34% 0.1 155)'
                      : bot.status === 'error'
                        ? 'oklch(42% 0.16 25)'
                        : 'oklch(38% 0.01 260)',
                  }}
                >
                  {bot.status}
                </span>
                <span
                  style={{
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 11.5,
                    background: 'oklch(94% 0.03 250)',
                    color: 'oklch(38% 0.14 250)',
                    fontWeight: 550,
                  }}
                >
                  {bot.ingest_mode}
                </span>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 11.5,
                    fontWeight: 550,
                    background: privacy.ready ? 'oklch(94% 0.04 155)' : 'oklch(95% 0.05 85)',
                    color: privacy.ready ? 'oklch(34% 0.1 155)' : 'oklch(40% 0.12 75)',
                  }}
                >
                  {privacy.ready ? (
                    <CheckCircleIcon size={12} weight="fill" aria-hidden="true" />
                  ) : (
                    <WarningCircleIcon size={12} weight="fill" aria-hidden="true" />
                  )}
                  <span>{privacy.label}</span>
                </span>
              </span>
            }
            description={
              <span>
                UID: <code>{bot.bot_uid}</code> · Debounce: {bot.debounce_secs}s / Max hold:{' '}
                {bot.max_hold_secs}s
                {bot.allowed_chat_ids.length > 0 && (
                  <> · Chats: {bot.allowed_chat_ids.join(', ')}</>
                )}
                {bot.admin_tg_user_ids.length > 0 && (
                  <> · Admins: {bot.admin_tg_user_ids.join(', ')}</>
                )}
              </span>
            }
            action={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {isConfirmingActivate ? (
                  <>
                    <AppActionButton
                      variant="primary"
                      size="sm"
                      disabled={toggleActive.isPending && toggleActive.variables?.bot.id === bot.id}
                      onClick={() => toggleActive.mutate({ bot, active: true })}
                    >
                      {toggleActive.isPending && toggleActive.variables?.bot.id === bot.id
                        ? 'Activating...'
                        : 'Activate Anyway'}
                    </AppActionButton>
                    <AppActionButton
                      variant="secondary"
                      size="sm"
                      onClick={() => setConfirmActivateBotId(null)}
                    >
                      Cancel
                    </AppActionButton>
                  </>
                ) : (
                  <AppActionButton
                    variant={isActive ? 'secondary' : 'primary'}
                    size="sm"
                    disabled={toggleActive.isPending && toggleActive.variables?.bot.id === bot.id}
                    onClick={() => {
                      if (!isActive && !privacy.ready) {
                        setConfirmActivateBotId(bot.id);
                        return;
                      }
                      toggleActive.mutate({ bot, active: !isActive });
                    }}
                  >
                    {isActive ? (
                      <>
                        <PauseIcon size={13} aria-hidden="true" />
                        <span>
                          {toggleActive.isPending && toggleActive.variables?.bot.id === bot.id
                            ? 'Pausing...'
                            : 'Pause'}
                        </span>
                      </>
                    ) : (
                      <>
                        <PlayIcon size={13} weight="fill" aria-hidden="true" />
                        <span>
                          {toggleActive.isPending && toggleActive.variables?.bot.id === bot.id
                            ? 'Activating...'
                            : 'Activate'}
                        </span>
                      </>
                    )}
                  </AppActionButton>
                )}
                <AppActionButton
                  variant="secondary"
                  size="sm"
                  disabled={
                    botHasUnsaved ||
                    (checkPermissions.isPending && checkPermissions.variables?.botId === bot.id)
                  }
                  title={
                    botHasUnsaved ? 'Save your changes before checking permissions.' : undefined
                  }
                  onClick={() => checkPermissions.mutate({ botId: bot.id, version: configVersion })}
                >
                  <ShieldCheckIcon size={13} aria-hidden="true" />
                  <span>
                    {checkPermissions.isPending && checkPermissions.variables?.botId === bot.id
                      ? 'Checking...'
                      : 'Check Permissions'}
                  </span>
                </AppActionButton>
                <AppActionButton variant="secondary" size="sm" onClick={() => beginEdit(bot)}>
                  Edit
                </AppActionButton>
                {confirmDeleteBotId === bot.id ? (
                  <>
                    <AppActionButton
                      variant="danger"
                      size="sm"
                      disabled={deleteBot.isPending && deleteBot.variables === bot.id}
                      onClick={() => deleteBot.mutate(bot.id)}
                    >
                      {deleteBot.isPending && deleteBot.variables === bot.id
                        ? 'Deleting...'
                        : 'Confirm Delete'}
                    </AppActionButton>
                    <AppActionButton
                      variant="secondary"
                      size="sm"
                      onClick={() => setConfirmDeleteBotId(null)}
                    >
                      Cancel
                    </AppActionButton>
                  </>
                ) : (
                  <AppActionButton
                    variant="secondary"
                    size="sm"
                    aria-label={`Delete ${bot.bot_username || bot.bot_uid}`}
                    onClick={() => setConfirmDeleteBotId(bot.id)}
                  >
                    <TrashIcon size={13} aria-hidden="true" />
                  </AppActionButton>
                )}
              </div>
            }
          >
            {bot.ingest_mode === 'webhook' && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 12,
                  color: 'var(--text-2)',
                }}
              >
                <span>Webhook path:</span>
                <code style={{ wordBreak: 'break-all' }}>{bot.webhook_path}</code>
                <AppCopyButton
                  text={webhookFullUrl}
                  label="Copy URL"
                  copiedLabel="Copied"
                  ariaLabel={`Copy webhook URL for ${bot.bot_username || bot.bot_uid}`}
                />
              </div>
            )}

            {bot.forbidden_terms.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                Forbidden terms: {bot.forbidden_terms.join(', ')}
              </div>
            )}

            {bot.last_error && <AppBanner tone="error">Last error: {bot.last_error}</AppBanner>}

            {!isActive && !privacy.ready && (
              <AppBanner tone="warning">
                Privacy Mode is enabled while group chats are configured. Run{' '}
                <code>/setprivacy</code> and choose <code>Disable</code> in @BotFather before
                activating so the bot can read group messages.
              </AppBanner>
            )}

            {botHasUnsaved && (
              <AppBanner tone="warning">
                Save your unsaved chat ID or token changes before checking permissions.
              </AppBanner>
            )}

            {permReport && (
              <AppBanner tone={permPassed ? 'success' : 'warning'}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong>
                    {permEmpty
                      ? 'Not checked yet - save at least one negative group Chat ID before checking permissions.'
                      : permPassed
                        ? `All ${permReport.chats.length} checked group chat(s) have Delete & Restrict permissions.`
                        : 'Missing required group admin permissions detected.'}
                  </strong>
                  {permReport.chats.map((ch) => (
                    <div key={ch.chat_id}>
                      <strong>{ch.chat_id}</strong> ({ch.status || 'unknown'}):{' '}
                      {ch.ok
                        ? 'OK (Delete + Restrict)'
                        : ch.error
                          ? ch.error
                          : `Missing ${
                              [
                                !ch.can_delete_messages ? 'Delete Messages' : null,
                                !ch.can_restrict_members ? 'Restrict Members' : null,
                              ]
                                .filter(Boolean)
                                .join(', ') || 'Administrator role'
                            }`}
                    </div>
                  ))}
                </div>
              </AppBanner>
            )}
          </AppSection>
        );
      })}

      {formOpen ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFormError(null);
            setStatusMessage(null);
            saveBot.mutate();
          }}
        >
          <AppSection title={editingBotId !== null ? 'Edit Telegram Bot' : 'Connect Telegram Bot'}>
            <AppField
              htmlFor={`tg-token-${siteId}`}
              label={
                editingBotId !== null
                  ? 'Bot Token (leave blank to keep existing encrypted token)'
                  : 'Bot Token *'
              }
            >
              <input
                id={`tg-token-${siteId}`}
                type="password"
                className="ww-field-input"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder="123456789:AA..."
                autoComplete="off"
              />
            </AppField>

            <AppField label="Ingestion Mode">
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {(['webhook', 'polling'] as const).map((mode) => (
                  <AppActionButton
                    key={mode}
                    variant={ingestMode === mode ? 'primary' : 'secondary'}
                    size="sm"
                    aria-pressed={ingestMode === mode}
                    onClick={() => setIngestMode(mode)}
                  >
                    {mode === 'webhook' ? 'Webhook (public HTTPS)' : 'Polling (NAT / local dev)'}
                  </AppActionButton>
                ))}
              </div>
            </AppField>

            <AppField
              htmlFor={`tg-chats-${siteId}`}
              label="Allowed Chat IDs (comma-separated, negative for groups)"
            >
              <input
                id={`tg-chats-${siteId}`}
                type="text"
                className="ww-field-input"
                value={allowedChatsInput}
                onChange={(e) => setAllowedChatsInput(e.target.value)}
                placeholder="-1001234567890"
              />
            </AppField>

            <AppField
              htmlFor={`tg-admins-${siteId}`}
              label="Admin TG User IDs (triggers human takeover pause when replying in group)"
            >
              <input
                id={`tg-admins-${siteId}`}
                type="text"
                className="ww-field-input"
                value={adminUsersInput}
                onChange={(e) => setAdminUsersInput(e.target.value)}
                placeholder="12345678, 98765432"
              />
            </AppField>

            <AppField
              htmlFor={`tg-terms-${siteId}`}
              label="Forbidden Terms (comma-separated, blocked by outbound safety checks)"
            >
              <input
                id={`tg-terms-${siteId}`}
                type="text"
                className="ww-field-input"
                value={forbiddenTermsInput}
                onChange={(e) => setForbiddenTermsInput(e.target.value)}
                placeholder="internal-vendor, private-codename"
              />
            </AppField>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 10,
                alignItems: 'end',
              }}
            >
              <AppField htmlFor={`tg-debounce-${siteId}`} label="Debounce seconds (5-300)">
                <input
                  id={`tg-debounce-${siteId}`}
                  type="number"
                  className="ww-field-input"
                  min={5}
                  max={300}
                  value={debounceSecs}
                  onChange={(e) => setDebounceSecs(e.target.value)}
                />
              </AppField>
              <AppField htmlFor={`tg-maxhold-${siteId}`} label="Max hold seconds (debounce-600)">
                <input
                  id={`tg-maxhold-${siteId}`}
                  type="number"
                  className="ww-field-input"
                  min={5}
                  max={600}
                  value={maxHoldSecs}
                  onChange={(e) => setMaxHoldSecs(e.target.value)}
                />
              </AppField>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              <AppActionButton variant="secondary" size="sm" onClick={resetForm}>
                Cancel
              </AppActionButton>
              <AppActionButton
                type="submit"
                variant="primary"
                size="sm"
                disabled={saveBot.isPending}
              >
                {saveBot.isPending
                  ? 'Saving...'
                  : editingBotId !== null
                    ? 'Save Changes'
                    : 'Add Bot (Paused)'}
              </AppActionButton>
            </div>
          </AppSection>
        </form>
      ) : (
        !isEmpty && (
          <div>
            <AppActionButton
              variant="secondary"
              size="sm"
              onClick={() => {
                resetForm();
                setShowAddForm(true);
              }}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>Add Telegram Bot</span>
            </AppActionButton>
          </div>
        )
      )}

      {siteId > 0 && (
        <CommunityModerationPolicy workspaceId={workspaceId} siteId={siteId} channel="telegram" />
      )}

      <AppBanner tone="info" role="note">
        <div>
          <strong>Safe zero-409 cutover:</strong> New bots start <code>paused</code> so you can
          verify Telegram BotFather Privacy Mode (<code>/setprivacy</code> to <code>Disable</code>{' '}
          for public groups) and stop any legacy poller on the same bot token before activating{' '}
          <code>{siteDomain || 'this product'}</code>.
        </div>
      </AppBanner>
    </div>
  );
}
