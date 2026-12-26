import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';
import {
  CheckCircleIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';

import { readJson } from '@/ui/inbox';
import { siteTelegramBotsQueryOptions, type TelegramBotPublic } from '@/ui/query-options';
import {
  formatTelegramIdList,
  formatTelegramTerms,
  parseTelegramIdListInput,
  parseTelegramTermsInput,
  telegramBotPrivacyReadyForGroups,
  validateTelegramTimingWindow,
} from './telegram-settings-state';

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
  const [botToken, setBotToken] = useState('');
  const [ingestMode, setIngestMode] = useState<'webhook' | 'polling'>('webhook');
  const [allowedChatsInput, setAllowedChatsInput] = useState('');
  const [adminUsersInput, setAdminUsersInput] = useState('');
  const [forbiddenTermsInput, setForbiddenTermsInput] = useState('');
  const [debounceSecs, setDebounceSecs] = useState('45');
  const [maxHoldSecs, setMaxHoldSecs] = useState('120');
  const [formError, setFormError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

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

  const invalidateBots = () =>
    queryClient.invalidateQueries({
      queryKey: siteTelegramBotsQueryOptions(workspaceId, siteId).queryKey,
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
      setStatusMessage(
        editingBotId !== null
          ? `Updated @${res.bot.bot_username || res.bot.bot_uid}.`
          : `Added @${res.bot.bot_username || res.bot.bot_uid} (starts paused for safe cutover).`,
      );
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
      setStatusMessage(
        vars.active
          ? `Activated @${res.bot.bot_username || res.bot.bot_uid}${res.webhook_url ? ` (${res.webhook_url})` : ` (${res.bot.ingest_mode})`}.`
          : `Paused @${res.bot.bot_username || res.bot.bot_uid}.`,
      );
      await invalidateBots();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Could not update bot state.');
    },
  });

  const deleteBot = useMutation({
    mutationFn: async (botId: number) =>
      fetch(`/api/sites/${siteId}/telegram/bots/${botId}`, {
        method: 'DELETE',
        credentials: 'include',
      }).then((res) => readJson<{ ok: boolean }>(res)),
    onSuccess: async () => {
      setFormError(null);
      setStatusMessage('Removed Telegram bot configuration.');
      await invalidateBots();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Failed to delete Telegram bot.');
    },
  });

  const bots = botsQuery.data?.bots ?? [];
  const formOpen = showAddForm || editingBotId !== null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Safe cutover guidance */}
      <div
        style={{
          padding: '10px 14px',
          borderRadius: 12,
          background: 'oklch(97.5% 0.002 260)',
          border: '1px solid oklch(91% 0.004 260)',
          fontSize: 12.5,
          lineHeight: 1.5,
          color: 'oklch(38% 0.01 260)',
        }}
      >
        <strong>Safe zero-409 cutover:</strong> New bots start <code>paused</code> so you can verify
        Telegram BotFather Privacy Mode (<code>/setprivacy → Disable</code> for public groups) and
        stop any legacy poller on the same bot token before activating{' '}
        <code>{siteDomain ? siteDomain : 'this product'}</code>.
      </div>

      {statusMessage && (
        <div
          role="status"
          style={{
            padding: '8px 12px',
            borderRadius: 10,
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            color: '#065f46',
            fontSize: 12.5,
          }}
        >
          {statusMessage}
        </div>
      )}

      {(formError || botsQuery.isError) && (
        <p className="arcops-v1-inline-error" role="alert">
          {formError ||
            (botsQuery.error instanceof Error
              ? botsQuery.error.message
              : 'Could not load Telegram bots.')}
        </p>
      )}

      {/* Existing bots */}
      {bots.map((bot) => {
        const privacy = telegramBotPrivacyReadyForGroups(bot);
        const isActive = bot.status === 'active';
        return (
          <div
            key={bot.id}
            className="arcops-v1-tier-card"
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 14 }}>
                    {bot.bot_username ? `@${bot.bot_username}` : `Bot ${bot.bot_uid}`}
                  </strong>
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: 999,
                      fontSize: 11.5,
                      fontWeight: 600,
                      background: isActive
                        ? '#ecfdf5'
                        : bot.status === 'error'
                          ? '#fef2f2'
                          : '#f1f5f9',
                      color: isActive ? '#047857' : bot.status === 'error' ? '#b91c1c' : '#475569',
                    }}
                  >
                    {bot.status}
                  </span>
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: 999,
                      fontSize: 11.5,
                      background: '#eff6ff',
                      color: '#1d4ed8',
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
                      background: privacy.ready ? '#ecfdf5' : '#fffbeb',
                      color: privacy.ready ? '#047857' : '#92400e',
                    }}
                  >
                    {privacy.ready ? (
                      <CheckCircleIcon size={12} weight="fill" aria-hidden="true" />
                    ) : (
                      <WarningCircleIcon size={12} weight="fill" aria-hidden="true" />
                    )}
                    <span>{privacy.label}</span>
                  </span>
                </div>

                <div style={{ fontSize: 12, color: 'oklch(48% 0.01 260)' }}>
                  UID: <code>{bot.bot_uid}</code> · Debounce: {bot.debounce_secs}s / Max hold:{' '}
                  {bot.max_hold_secs}s
                  {bot.allowed_chat_ids.length > 0 && (
                    <> · Chats: {bot.allowed_chat_ids.join(', ')}</>
                  )}
                  {bot.admin_tg_user_ids.length > 0 && (
                    <> · Admins: {bot.admin_tg_user_ids.join(', ')}</>
                  )}
                </div>

                {bot.ingest_mode === 'webhook' && (
                  <div style={{ fontSize: 12, color: 'oklch(48% 0.01 260)' }}>
                    Webhook path: <code>{bot.webhook_path}</code>
                  </div>
                )}

                {bot.forbidden_terms.length > 0 && (
                  <div style={{ fontSize: 12, color: 'oklch(48% 0.01 260)' }}>
                    Forbidden terms: {bot.forbidden_terms.join(', ')}
                  </div>
                )}

                {bot.last_error && (
                  <div style={{ fontSize: 12, color: '#b91c1c' }}>Last error: {bot.last_error}</div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Button
                  type="button"
                  variant={isActive ? 'secondary' : 'primary'}
                  size="sm"
                  loading={toggleActive.isPending && toggleActive.variables?.bot.id === bot.id}
                  onClick={() => toggleActive.mutate({ bot, active: !isActive })}
                >
                  {isActive ? (
                    <>
                      <PauseIcon aria-hidden="true" />
                      <span>Pause</span>
                    </>
                  ) : (
                    <>
                      <PlayIcon weight="fill" aria-hidden="true" />
                      <span>Activate</span>
                    </>
                  )}
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => beginEdit(bot)}>
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={deleteBot.isPending && deleteBot.variables === bot.id}
                  aria-label={`Delete ${bot.bot_username || bot.bot_uid}`}
                  onClick={() => deleteBot.mutate(bot.id)}
                >
                  <TrashIcon aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
        );
      })}

      {/* Add / Edit Bot Form */}
      {formOpen ? (
        <form
          className="arcops-v1-tier-card"
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            setFormError(null);
            setStatusMessage(null);
            saveBot.mutate();
          }}
        >
          <strong style={{ fontSize: 13.5 }}>
            {editingBotId !== null ? 'Edit Telegram Bot' : 'Connect Telegram Bot'}
          </strong>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            <span>
              Bot Token{' '}
              {editingBotId !== null ? '(leave blank to keep existing encrypted token)' : '*'}
            </span>
            <input
              type="password"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder="123456789:AA..."
              autoComplete="off"
              style={{
                height: 34,
                padding: '0 10px',
                borderRadius: 8,
                border: '1px solid oklch(88% 0.004 260)',
                font: 'inherit',
                fontSize: 13,
              }}
            />
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
            <span>Ingestion Mode</span>
            <div style={{ display: 'flex', gap: 8 }}>
              {(['webhook', 'polling'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setIngestMode(mode)}
                  style={{
                    height: 30,
                    padding: '0 12px',
                    borderRadius: 999,
                    border:
                      ingestMode === mode
                        ? '1px solid oklch(20% 0.01 260)'
                        : '1px solid oklch(88% 0.004 260)',
                    background: ingestMode === mode ? 'oklch(18% 0.01 260)' : '#fff',
                    color: ingestMode === mode ? '#fff' : 'oklch(28% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12,
                    fontWeight: 560,
                    cursor: 'pointer',
                  }}
                >
                  {mode === 'webhook' ? 'Webhook (public HTTPS)' : 'Polling (NAT / local dev)'}
                </button>
              ))}
            </div>
          </div>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            <span>Allowed Chat IDs (comma-separated, negative for groups)</span>
            <input
              type="text"
              value={allowedChatsInput}
              onChange={(e) => setAllowedChatsInput(e.target.value)}
              placeholder="-1001234567890"
              style={{
                height: 34,
                padding: '0 10px',
                borderRadius: 8,
                border: '1px solid oklch(88% 0.004 260)',
                font: 'inherit',
                fontSize: 13,
              }}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            <span>Admin TG User IDs (triggers human takeover pause when replying in group)</span>
            <input
              type="text"
              value={adminUsersInput}
              onChange={(e) => setAdminUsersInput(e.target.value)}
              placeholder="12345678, 98765432"
              style={{
                height: 34,
                padding: '0 10px',
                borderRadius: 8,
                border: '1px solid oklch(88% 0.004 260)',
                font: 'inherit',
                fontSize: 13,
              }}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            <span>Forbidden Terms (comma-separated, blocked by outbound safety checks)</span>
            <input
              type="text"
              value={forbiddenTermsInput}
              onChange={(e) => setForbiddenTermsInput(e.target.value)}
              placeholder="internal-vendor, private-codename"
              style={{
                height: 34,
                padding: '0 10px',
                borderRadius: 8,
                border: '1px solid oklch(88% 0.004 260)',
                font: 'inherit',
                fontSize: 13,
              }}
            />
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
              <span>Debounce seconds (5–300)</span>
              <input
                type="number"
                min={5}
                max={300}
                value={debounceSecs}
                onChange={(e) => setDebounceSecs(e.target.value)}
                style={{
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 8,
                  border: '1px solid oklch(88% 0.004 260)',
                  font: 'inherit',
                  fontSize: 13,
                }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
              <span>Max hold seconds (debounce–600)</span>
              <input
                type="number"
                min={5}
                max={600}
                value={maxHoldSecs}
                onChange={(e) => setMaxHoldSecs(e.target.value)}
                style={{
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 8,
                  border: '1px solid oklch(88% 0.004 260)',
                  font: 'inherit',
                  fontSize: 13,
                }}
              />
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button type="button" variant="secondary" size="sm" onClick={resetForm}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={saveBot.isPending}>
              {editingBotId !== null ? 'Save Changes' : 'Add Bot (Paused)'}
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              resetForm();
              setShowAddForm(true);
            }}
          >
            <PlusIcon aria-hidden="true" />
            <span>Add Telegram Bot</span>
          </Button>
        </div>
      )}
    </div>
  );
}
