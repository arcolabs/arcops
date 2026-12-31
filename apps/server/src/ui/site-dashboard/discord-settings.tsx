import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowsClockwiseIcon,
  DiscordLogoIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  ShieldCheckIcon,
  TrashIcon,
} from '@phosphor-icons/react';

import { readJson } from '@/ui/inbox';
import {
  siteDiscordBotsQueryOptions,
  type DiscordBotPermissionsPayload,
  type DiscordBotPublic,
  type DiscordGuildChannelsPayload,
} from '@/ui/query-options';
import { CommunityModerationPolicy } from './community-moderation-policy';
import {
  AppActionButton,
  AppBanner,
  AppEmptyState,
  AppField,
  AppSection,
  AppSwitchRow,
} from './connect-app-primitives';
import {
  discordBotConfigVersion,
  formatDiscordBotRoutingSummary,
  formatDiscordIdList,
  formatDiscordPermissionLabel,
  formatDiscordTerms,
  groupDiscordGuildChannels,
  isDiscordBotPermissionReportCurrent,
  parseDiscordSnowflakeInput,
  parseDiscordSnowflakeListInput,
  parseDiscordTermsInput,
  toggleStringId,
  validateDiscordTimingWindow,
  type DiscordGuildChannelItem,
} from './discord-settings-state';

function parseListQuiet(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function sameIdSet(raw: string, saved: readonly string[]): boolean {
  const a = [...new Set(parseListQuiet(raw))].sort();
  const b = [...new Set(saved)].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function channelPickerRow(
  ch: DiscordGuildChannelItem,
  selected: readonly string[],
  onToggle: (id: string) => void,
  prefix: string,
) {
  const checked = selected.includes(ch.id);
  return (
    <label
      key={ch.id}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 12,
        padding: '3px 6px',
        borderRadius: 6,
        cursor: 'pointer',
        background: checked ? 'oklch(94% 0.025 260)' : 'transparent',
      }}
    >
      <input type="checkbox" checked={checked} onChange={() => onToggle(ch.id)} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {prefix}
        {ch.name || ch.id}
      </span>
    </label>
  );
}

export function DiscordSettings({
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
    ...siteDiscordBotsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });

  const [showAddForm, setShowAddForm] = useState(false);
  const [editingBotId, setEditingBotId] = useState<number | null>(null);
  const [confirmDeleteBotId, setConfirmDeleteBotId] = useState<number | null>(null);

  const [botToken, setBotToken] = useState('');
  const [guildId, setGuildId] = useState('');
  const [ticketCategoryInput, setTicketCategoryInput] = useState('');
  const [forumChannelInput, setForumChannelInput] = useState('');
  const [publicChannelInput, setPublicChannelInput] = useState('');
  const [guardOnlyChannelInput, setGuardOnlyChannelInput] = useState('');
  const [ticketPanelChannelId, setTicketPanelChannelId] = useState('');
  const [staffRoleInput, setStaffRoleInput] = useState('');
  const [trustedRoleInput, setTrustedRoleInput] = useState('');
  const [adminUserInput, setAdminUserInput] = useState('');
  const [forbiddenTermsInput, setForbiddenTermsInput] = useState('');
  const [autoThreadOnReply, setAutoThreadOnReply] = useState(true);
  const [debounceSecs, setDebounceSecs] = useState('30');
  const [maxHoldSecs, setMaxHoldSecs] = useState('90');

  const [guildMeta, setGuildMeta] = useState<{
    botId: number;
    guildId: string;
    requestId: number;
    data: DiscordGuildChannelsPayload;
  } | null>(null);
  const [permissionsByBot, setPermissionsByBot] = useState<
    Record<number, { version: string; report: DiscordBotPermissionsPayload }>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    text: string;
    tone: 'success' | 'warning';
  } | null>(null);

  const metaRequestSeqRef = useRef(0);
  const editingBotIdRef = useRef<number | null>(null);
  const guildIdRef = useRef('');
  editingBotIdRef.current = editingBotId;
  guildIdRef.current = guildId;

  const bots = botsQuery.data?.bots ?? [];
  const editingBot = useMemo(
    () => (editingBotId !== null ? (bots.find((b) => b.id === editingBotId) ?? null) : null),
    [bots, editingBotId],
  );
  const isGuildIdDirty = Boolean(editingBot && guildId.trim() !== editingBot.guild_id);

  const activeGuildMeta =
    guildMeta &&
    editingBotId !== null &&
    !isGuildIdDirty &&
    guildMeta.botId === editingBotId &&
    guildMeta.guildId === guildId.trim()
      ? guildMeta.data
      : null;

  const groupedChannels = useMemo(
    () => (activeGuildMeta ? groupDiscordGuildChannels(activeGuildMeta.channels) : null),
    [activeGuildMeta],
  );
  const assignableRoles = useMemo(
    () => (activeGuildMeta ? activeGuildMeta.roles.filter((r) => r.name !== '@everyone') : []),
    [activeGuildMeta],
  );

  const hasUnsavedRoutingChanges = (bot: DiscordBotPublic): boolean => {
    if (editingBotId !== bot.id) return false;
    return (
      botToken.trim().length > 0 ||
      guildId.trim() !== bot.guild_id ||
      !sameIdSet(ticketCategoryInput, bot.ticket_category_ids) ||
      !sameIdSet(forumChannelInput, bot.forum_channel_ids) ||
      !sameIdSet(publicChannelInput, bot.public_channel_ids) ||
      !sameIdSet(guardOnlyChannelInput, bot.guard_only_channel_ids) ||
      (ticketPanelChannelId.trim() || null) !== (bot.ticket_panel_channel_id ?? null)
    );
  };

  const hasUnsavedTicketPanelChanges = (bot: DiscordBotPublic): boolean => {
    if (editingBotId !== bot.id) return false;
    return (
      botToken.trim().length > 0 ||
      guildId.trim() !== bot.guild_id ||
      (ticketPanelChannelId.trim() || null) !== (bot.ticket_panel_channel_id ?? null)
    );
  };

  const resetForm = () => {
    metaRequestSeqRef.current += 1;
    editingBotIdRef.current = null;
    guildIdRef.current = '';
    setShowAddForm(false);
    setEditingBotId(null);
    setBotToken('');
    setGuildId('');
    setTicketCategoryInput('');
    setForumChannelInput('');
    setPublicChannelInput('');
    setGuardOnlyChannelInput('');
    setTicketPanelChannelId('');
    setStaffRoleInput('');
    setTrustedRoleInput('');
    setAdminUserInput('');
    setForbiddenTermsInput('');
    setAutoThreadOnReply(true);
    setDebounceSecs('30');
    setMaxHoldSecs('90');
    setGuildMeta(null);
    setFormError(null);
  };

  const beginEdit = (bot: DiscordBotPublic) => {
    metaRequestSeqRef.current += 1;
    editingBotIdRef.current = bot.id;
    guildIdRef.current = bot.guild_id;
    setShowAddForm(false);
    setEditingBotId(bot.id);
    setConfirmDeleteBotId(null);
    setBotToken('');
    setGuildId(bot.guild_id);
    setTicketCategoryInput(formatDiscordIdList(bot.ticket_category_ids));
    setForumChannelInput(formatDiscordIdList(bot.forum_channel_ids));
    setPublicChannelInput(formatDiscordIdList(bot.public_channel_ids));
    setGuardOnlyChannelInput(formatDiscordIdList(bot.guard_only_channel_ids));
    setTicketPanelChannelId(bot.ticket_panel_channel_id ?? '');
    setStaffRoleInput(formatDiscordIdList(bot.staff_role_ids));
    setTrustedRoleInput(formatDiscordIdList(bot.trusted_role_ids));
    setAdminUserInput(formatDiscordIdList(bot.admin_discord_user_ids));
    setForbiddenTermsInput(formatDiscordTerms(bot.forbidden_terms));
    setAutoThreadOnReply(bot.auto_thread_on_reply);
    setDebounceSecs(String(bot.debounce_secs));
    setMaxHoldSecs(String(bot.max_hold_secs));
    setGuildMeta(null);
    setFormError(null);
    setStatusMessage(null);
  };

  const handleGuildIdChange = (next: string) => {
    metaRequestSeqRef.current += 1;
    guildIdRef.current = next;
    setGuildId(next);
    setGuildMeta(null);
  };

  const botsQueryKey = siteDiscordBotsQueryOptions(workspaceId, siteId).queryKey;
  const invalidateBots = () => queryClient.invalidateQueries({ queryKey: botsQueryKey });

  const loadGuildMeta = useMutation({
    mutationFn: async (vars: { botId: number; guildId: string; requestId: number }) =>
      fetch(`/api/sites/${siteId}/discord/bots/${vars.botId}/channels`, {
        method: 'GET',
        credentials: 'include',
      }).then((res) => readJson<DiscordGuildChannelsPayload>(res)),
    onSuccess: (data, vars) => {
      if (
        vars.requestId !== metaRequestSeqRef.current ||
        editingBotIdRef.current !== vars.botId ||
        guildIdRef.current.trim() !== vars.guildId ||
        data.bot_id !== vars.botId ||
        data.guild_id !== vars.guildId
      ) {
        return;
      }
      setFormError(null);
      setGuildMeta({
        botId: vars.botId,
        guildId: vars.guildId,
        requestId: vars.requestId,
        data,
      });
      setStatusMessage({
        text: `Loaded ${data.channels.length} channels and ${data.roles.length} roles from guild ${data.guild_id}.`,
        tone: 'success',
      });
    },
    onError: (err, vars) => {
      if (vars.requestId !== metaRequestSeqRef.current) return;
      setFormError(
        err instanceof Error ? err.message : 'Could not fetch Discord channels and roles.',
      );
    },
  });

  const triggerLoadGuildMeta = (botId: number, targetGuildId: string) => {
    const cleanGuildId = targetGuildId.trim();
    const requestId = ++metaRequestSeqRef.current;
    loadGuildMeta.mutate({ botId, guildId: cleanGuildId, requestId });
  };

  const checkPermissions = useMutation({
    mutationFn: async (vars: { botId: number; version: string }) =>
      fetch(`/api/sites/${siteId}/discord/bots/${vars.botId}/permissions`, {
        method: 'GET',
        credentials: 'include',
      }).then((res) => readJson<DiscordBotPermissionsPayload>(res)),
    onSuccess: (data, vars) => {
      const latestBots = queryClient.getQueryData<{ bots: DiscordBotPublic[] }>(botsQueryKey)?.bots;
      const latestBot = latestBots?.find((b) => b.id === vars.botId);
      if (
        !latestBot ||
        discordBotConfigVersion(latestBot) !== vars.version ||
        data.bot_id !== vars.botId
      ) {
        return;
      }
      setFormError(null);
      setPermissionsByBot((prev) => ({
        ...prev,
        [vars.botId]: { version: vars.version, report: data },
      }));
      if (data.channels.length === 0) {
        setStatusMessage({
          text: `Not checked yet - save at least one channel for @${data.bot_username || data.bot_uid} before checking permissions.`,
          tone: 'warning',
        });
      } else if (data.all_ok) {
        setStatusMessage({
          text: `Permission check passed for @${data.bot_username || data.bot_uid}.`,
          tone: 'success',
        });
      } else {
        setStatusMessage({
          text: `Some channels are missing required permissions for @${data.bot_username || data.bot_uid}.`,
          tone: 'warning',
        });
      }
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Could not check Discord bot permissions.');
    },
  });

  const publishTicketPanel = useMutation({
    mutationFn: async (botId: number) =>
      fetch(`/api/sites/${siteId}/discord/bots/${botId}/ticket-panel`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).then((res) => readJson<{ ok: boolean; channel_id: string; message_id: string }>(res)),
    onSuccess: (data) => {
      setFormError(null);
      setStatusMessage({
        text: `Published Create Ticket panel to channel ${data.channel_id}.`,
        tone: 'success',
      });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Could not publish Discord ticket panel.');
    },
  });

  const saveBot = useMutation({
    mutationFn: async () => {
      const parsedGuild = parseDiscordSnowflakeInput(guildId, 'Guild (Server) ID');
      const parsedTicketCategories = parseDiscordSnowflakeListInput(
        ticketCategoryInput,
        'Ticket categories',
      );
      const parsedForums = parseDiscordSnowflakeListInput(forumChannelInput, 'Forum channels');
      const parsedPublic = parseDiscordSnowflakeListInput(publicChannelInput, 'Public channels');
      const parsedGuardOnly = parseDiscordSnowflakeListInput(
        guardOnlyChannelInput,
        'Guard-only channels',
      );
      const parsedTicketPanel = ticketPanelChannelId.trim()
        ? parseDiscordSnowflakeInput(ticketPanelChannelId, 'Ticket panel channel ID')
        : null;
      const parsedStaffRoles = parseDiscordSnowflakeListInput(staffRoleInput, 'Staff roles');
      const parsedTrustedRoles = parseDiscordSnowflakeListInput(trustedRoleInput, 'Trusted roles');
      const parsedAdmins = parseDiscordSnowflakeListInput(adminUserInput, 'Admin user IDs');
      const parsedTerms = parseDiscordTermsInput(forbiddenTermsInput);
      const parsedDebounce = Number(debounceSecs.trim() || '30');
      const parsedMaxHold = Number(maxHoldSecs.trim() || '90');
      validateDiscordTimingWindow(parsedDebounce, parsedMaxHold);

      const commonPayload: Record<string, unknown> = {
        guild_id: parsedGuild,
        ticket_category_ids: parsedTicketCategories,
        forum_channel_ids: parsedForums,
        public_channel_ids: parsedPublic,
        guard_only_channel_ids: parsedGuardOnly,
        ticket_panel_channel_id: parsedTicketPanel,
        staff_role_ids: parsedStaffRoles,
        trusted_role_ids: parsedTrustedRoles,
        admin_discord_user_ids: parsedAdmins,
        forbidden_terms: parsedTerms,
        auto_thread_on_reply: autoThreadOnReply,
        debounce_secs: parsedDebounce,
        max_hold_secs: parsedMaxHold,
      };

      if (editingBotId !== null) {
        if (botToken.trim()) commonPayload.bot_token = botToken.trim();
        return fetch(`/api/sites/${siteId}/discord/bots/${editingBotId}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(commonPayload),
        }).then((res) => readJson<{ bot: DiscordBotPublic }>(res));
      }

      if (!botToken.trim()) {
        throw new Error('Discord bot token from Developer Portal is required.');
      }
      return fetch(`/api/sites/${siteId}/discord/bots`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...commonPayload, bot_token: botToken.trim() }),
      }).then((res) => readJson<{ bot: DiscordBotPublic }>(res));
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
      await invalidateBots();
      if (wasEdit) {
        setStatusMessage({
          text: `Updated @${res.bot.bot_username || res.bot.bot_uid}.`,
          tone: 'success',
        });
        resetForm();
      } else {
        beginEdit(res.bot);
        setStatusMessage({
          text: `Added @${res.bot.bot_username || res.bot.bot_uid} (paused). Select channels and roles below, verify permissions, then click Activate.`,
          tone: 'success',
        });
        triggerLoadGuildMeta(res.bot.id, res.bot.guild_id);
      }
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Failed to save Discord bot.');
    },
  });

  const toggleActive = useMutation({
    mutationFn: async (input: { bot: DiscordBotPublic; active: boolean }) =>
      fetch(`/api/sites/${siteId}/discord/bots/${input.bot.id}/activate`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: input.active }),
      }).then((res) => readJson<{ ok: boolean; bot: DiscordBotPublic }>(res)),
    onSuccess: async (res, vars) => {
      setFormError(null);
      setStatusMessage({
        text: vars.active
          ? `Activated @${res.bot.bot_username || res.bot.bot_uid}.`
          : `Paused @${res.bot.bot_username || res.bot.bot_uid}.`,
        tone: 'success',
      });
      await invalidateBots();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Could not update Discord bot state.');
    },
  });

  const deleteBot = useMutation({
    mutationFn: async (botId: number) =>
      fetch(`/api/sites/${siteId}/discord/bots/${botId}`, {
        method: 'DELETE',
        credentials: 'include',
      }).then((res) => readJson<{ ok: boolean }>(res)),
    onSuccess: async (_, botId) => {
      setFormError(null);
      setConfirmDeleteBotId(null);
      setPermissionsByBot((prev) => {
        if (!(botId in prev)) return prev;
        const next = { ...prev };
        delete next[botId];
        return next;
      });
      if (editingBotId === botId) resetForm();
      setStatusMessage({ text: 'Removed Discord bot configuration.', tone: 'success' });
      await invalidateBots();
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : 'Failed to delete Discord bot.');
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

  const formOpen = showAddForm || editingBotId !== null;
  const isEmpty = bots.length === 0 && !formOpen;
  const toggleInputId = (current: string, setter: (v: string) => void, id: string) => {
    setter(formatDiscordIdList(toggleStringId(parseListQuiet(current), id)));
  };
  const savedPanelIdMissingFromOptions = Boolean(
    groupedChannels &&
    ticketPanelChannelId.trim() &&
    !groupedChannels.textChannels.some((ch) => ch.id === ticketPanelChannelId.trim()),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {statusMessage && <AppBanner tone={statusMessage.tone}>{statusMessage.text}</AppBanner>}

      {(formError || botsQuery.isError) && (
        <AppBanner tone="error">
          {formError ||
            (botsQuery.error instanceof Error
              ? botsQuery.error.message
              : 'Could not load Discord bots.')}
        </AppBanner>
      )}

      {isEmpty && (
        <AppEmptyState
          icon={<DiscordLogoIcon size={24} />}
          title="No Discord bot connected yet"
          description={`Connect a least-privilege Discord bot to route support threads, tickets, and moderation for ${siteDomain || 'this product'}. New bots start paused so you can verify permissions first.`}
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
              <span>Add Discord Bot</span>
            </AppActionButton>
          }
        />
      )}

      {bots.map((bot) => {
        const isActive = bot.status === 'active';
        const configVersion = discordBotConfigVersion(bot);
        const permEntry = permissionsByBot[bot.id];
        const permReport = isDiscordBotPermissionReportCurrent(permEntry, configVersion)
          ? permEntry!.report
          : null;
        const permEmpty = Boolean(permReport && permReport.channels.length === 0);
        const permPassed = Boolean(permReport && !permEmpty && permReport.all_ok);
        const botHasUnsaved = hasUnsavedRoutingChanges(bot);
        const panelHasUnsaved = hasUnsavedTicketPanelChanges(bot);
        const panelChannelCheck = bot.ticket_panel_channel_id
          ? permReport?.channels.find((ch) => ch.channel_id === bot.ticket_panel_channel_id)
          : undefined;
        const panelMissingCreatePrivateThreads = Boolean(
          panelChannelCheck &&
          !panelChannelCheck.ok &&
          panelChannelCheck.missing_required.includes('CREATE_PRIVATE_THREADS'),
        );
        const publishDisabled =
          !bot.ticket_panel_channel_id ||
          panelHasUnsaved ||
          !isActive ||
          panelMissingCreatePrivateThreads ||
          (publishTicketPanel.isPending && publishTicketPanel.variables === bot.id);
        const publishDisabledTitle = !bot.ticket_panel_channel_id
          ? 'Configure and save a Ticket Panel Channel ID first.'
          : panelHasUnsaved
            ? 'Save your Guild ID, bot token, or Ticket Panel Channel ID changes first.'
            : !isActive
              ? 'Activate this bot before publishing the ticket panel so button clicks are handled.'
              : panelMissingCreatePrivateThreads
                ? 'Grant Create Private Threads on the Ticket Panel channel before publishing.'
                : undefined;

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
                {bot.auto_thread_on_reply && (
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: 999,
                      fontSize: 11.5,
                      background: 'oklch(94% 0.03 260)',
                      color: 'oklch(38% 0.14 260)',
                      fontWeight: 550,
                    }}
                  >
                    Auto-thread
                  </span>
                )}
              </span>
            }
            description={
              <span>
                Guild: <code>{bot.guild_id}</code> · UID: <code>{bot.bot_uid}</code> · Debounce:{' '}
                {bot.debounce_secs}s / Max hold: {bot.max_hold_secs}s
                <br />
                {formatDiscordBotRoutingSummary(bot)}
              </span>
            }
            action={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <AppActionButton
                  variant={isActive ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={toggleActive.isPending && toggleActive.variables?.bot.id === bot.id}
                  onClick={() => toggleActive.mutate({ bot, active: !isActive })}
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
                <AppActionButton
                  variant="secondary"
                  size="sm"
                  disabled={publishDisabled}
                  title={publishDisabledTitle}
                  onClick={() => publishTicketPanel.mutate(bot.id)}
                >
                  <span>
                    {publishTicketPanel.isPending && publishTicketPanel.variables === bot.id
                      ? 'Publishing...'
                      : 'Publish Ticket Panel'}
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
            {bot.last_error && <AppBanner tone="error">Last error: {bot.last_error}</AppBanner>}

            {botHasUnsaved && (
              <AppBanner tone="warning">
                Save your unsaved routing, guild, or token changes before checking permissions.
              </AppBanner>
            )}

            {bot.ticket_panel_channel_id && !isActive && (
              <AppBanner tone="warning">
                Activate this bot before publishing the ticket panel so Discord button interactions
                are handled.
              </AppBanner>
            )}

            {panelMissingCreatePrivateThreads && (
              <AppBanner tone="warning">
                The Ticket Panel channel is missing <code>Create Private Threads</code>. Grant it in
                Discord before publishing the panel.
              </AppBanner>
            )}

            {permReport && (
              <AppBanner tone={permPassed ? 'success' : 'warning'}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong>
                    {permEmpty
                      ? 'Not checked yet - save at least one channel before checking permissions.'
                      : permPassed
                        ? `All ${permReport.channels.length} checked channel(s) have required permissions.`
                        : 'Missing required permissions detected.'}
                  </strong>
                  {permReport.has_administrator && (
                    <div>
                      Warning: this bot currently has <code>Administrator</code>. Replace it with
                      only the 7 least-privilege permissions (plus{' '}
                      <code>Create Private Threads</code> on the Ticket Panel channel).
                    </div>
                  )}
                  {permReport.channels.map((ch) => (
                    <div key={ch.channel_id}>
                      <strong>#{ch.name || ch.channel_id}</strong> ({ch.role}):{' '}
                      {ch.ok
                        ? 'OK'
                        : ch.error
                          ? ch.error
                          : `Missing ${ch.missing_required.map(formatDiscordPermissionLabel).join(', ')}`}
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
          <AppSection
            title={editingBotId !== null ? 'Edit Discord Bot' : 'Connect Discord Bot'}
            action={
              editingBotId !== null ? (
                <AppActionButton
                  variant="secondary"
                  size="sm"
                  disabled={isGuildIdDirty || loadGuildMeta.isPending}
                  title={
                    isGuildIdDirty
                      ? 'Save the new Guild ID first, then reload channels and roles.'
                      : undefined
                  }
                  onClick={() => triggerLoadGuildMeta(editingBotId, guildId)}
                >
                  <ArrowsClockwiseIcon size={13} aria-hidden="true" />
                  <span>
                    {loadGuildMeta.isPending ? 'Loading...' : 'Load Server Channels & Roles'}
                  </span>
                </AppActionButton>
              ) : undefined
            }
          >
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 10,
                alignItems: 'end',
              }}
            >
              <AppField
                htmlFor={`dc-token-${siteId}`}
                label={
                  editingBotId !== null
                    ? 'Bot Token (leave blank to keep encrypted token)'
                    : 'Bot Token *'
                }
              >
                <input
                  id={`dc-token-${siteId}`}
                  type="password"
                  className="ww-field-input"
                  value={botToken}
                  onChange={(e) => setBotToken(e.target.value)}
                  placeholder="MTI3..."
                  autoComplete="off"
                />
              </AppField>

              <AppField htmlFor={`dc-guild-${siteId}`} label="Guild (Server) ID *">
                <input
                  id={`dc-guild-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={guildId}
                  onChange={(e) => handleGuildIdChange(e.target.value)}
                  placeholder="123456789012345678"
                  autoComplete="off"
                />
              </AppField>
            </div>

            <AppSwitchRow
              id={`dc-auto-thread-${siteId}`}
              label="Auto-create a thread on first reply in flat public channels"
              checked={autoThreadOnReply}
              onChange={setAutoThreadOnReply}
            />

            {isGuildIdDirty && (
              <AppBanner tone="warning">
                Save the new Guild ID first, then reload channels and roles.
              </AppBanner>
            )}

            {groupedChannels && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: 10,
                  padding: 10,
                  borderRadius: 8,
                  background: 'var(--surface)',
                  border: '1px solid oklch(89% 0.004 260)',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontSize: 12 }}>Ticket Categories (private)</strong>
                  <div style={{ maxHeight: 140, overflowY: 'auto' }}>
                    {groupedChannels.categories.length === 0 ? (
                      <span style={{ fontSize: 12, color: 'var(--text-2)' }}>No categories</span>
                    ) : (
                      groupedChannels.categories.map((ch) =>
                        channelPickerRow(
                          ch,
                          parseListQuiet(ticketCategoryInput),
                          (id) => toggleInputId(ticketCategoryInput, setTicketCategoryInput, id),
                          '',
                        ),
                      )
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontSize: 12 }}>Public Support Channels</strong>
                  <div style={{ maxHeight: 140, overflowY: 'auto' }}>
                    {groupedChannels.textChannels.map((ch) =>
                      channelPickerRow(
                        ch,
                        parseListQuiet(publicChannelInput),
                        (id) => toggleInputId(publicChannelInput, setPublicChannelInput, id),
                        '#',
                      ),
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontSize: 12 }}>Forum Channels</strong>
                  <div style={{ maxHeight: 140, overflowY: 'auto' }}>
                    {groupedChannels.forums.length === 0 ? (
                      <span style={{ fontSize: 12, color: 'var(--text-2)' }}>No forums</span>
                    ) : (
                      groupedChannels.forums.map((ch) =>
                        channelPickerRow(
                          ch,
                          parseListQuiet(forumChannelInput),
                          (id) => toggleInputId(forumChannelInput, setForumChannelInput, id),
                          '',
                        ),
                      )
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontSize: 12 }}>Guard-Only Channels</strong>
                  <div style={{ maxHeight: 140, overflowY: 'auto' }}>
                    {groupedChannels.textChannels.map((ch) =>
                      channelPickerRow(
                        ch,
                        parseListQuiet(guardOnlyChannelInput),
                        (id) => toggleInputId(guardOnlyChannelInput, setGuardOnlyChannelInput, id),
                        '#',
                      ),
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontSize: 12 }}>Staff Roles (auto-takeover)</strong>
                  <div style={{ maxHeight: 140, overflowY: 'auto' }}>
                    {assignableRoles.map((r) => (
                      <label
                        key={r.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          padding: '3px 6px',
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={parseListQuiet(staffRoleInput).includes(r.id)}
                          onChange={() => toggleInputId(staffRoleInput, setStaffRoleInput, r.id)}
                        />
                        <span>@{r.name}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <strong style={{ fontSize: 12 }}>Trusted Roles (whitelist)</strong>
                  <div style={{ maxHeight: 140, overflowY: 'auto' }}>
                    {assignableRoles.map((r) => (
                      <label
                        key={r.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          padding: '3px 6px',
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={parseListQuiet(trustedRoleInput).includes(r.id)}
                          onChange={() =>
                            toggleInputId(trustedRoleInput, setTrustedRoleInput, r.id)
                          }
                        />
                        <span>@{r.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 10,
                alignItems: 'end',
              }}
            >
              <AppField htmlFor={`dc-ticket-cats-${siteId}`} label="Ticket Categories (IDs)">
                <input
                  id={`dc-ticket-cats-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={ticketCategoryInput}
                  onChange={(e) => setTicketCategoryInput(e.target.value)}
                  placeholder="Comma-separated snowflakes"
                />
              </AppField>
              <AppField htmlFor={`dc-public-ch-${siteId}`} label="Public Support Channels (IDs)">
                <input
                  id={`dc-public-ch-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={publicChannelInput}
                  onChange={(e) => setPublicChannelInput(e.target.value)}
                  placeholder="Comma-separated snowflakes"
                />
              </AppField>
              <AppField htmlFor={`dc-forums-${siteId}`} label="Forum Channels (IDs)">
                <input
                  id={`dc-forums-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={forumChannelInput}
                  onChange={(e) => setForumChannelInput(e.target.value)}
                  placeholder="Comma-separated snowflakes"
                />
              </AppField>
              <AppField htmlFor={`dc-guard-ch-${siteId}`} label="Guard-Only Channels (IDs)">
                <input
                  id={`dc-guard-ch-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={guardOnlyChannelInput}
                  onChange={(e) => setGuardOnlyChannelInput(e.target.value)}
                  placeholder="e.g. #please_read"
                />
              </AppField>
              <AppField
                htmlFor={`dc-panel-ch-${siteId}`}
                label="Ticket Panel Channel ID (tickets & PII redirect)"
              >
                {groupedChannels ? (
                  <select
                    id={`dc-panel-ch-${siteId}`}
                    className="ww-field-input"
                    value={ticketPanelChannelId}
                    onChange={(e) => setTicketPanelChannelId(e.target.value)}
                  >
                    <option value="">None (generic redirect)</option>
                    {savedPanelIdMissingFromOptions && (
                      <option value={ticketPanelChannelId}>
                        Unknown channel ({ticketPanelChannelId})
                      </option>
                    )}
                    {groupedChannels.textChannels.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        #{ch.name || ch.id}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={`dc-panel-ch-${siteId}`}
                    type="text"
                    className="ww-field-input"
                    value={ticketPanelChannelId}
                    onChange={(e) => setTicketPanelChannelId(e.target.value)}
                    placeholder="e.g. #open-ticket channel ID"
                  />
                )}
              </AppField>
              <AppField htmlFor={`dc-admins-${siteId}`} label="Admin Discord User IDs">
                <input
                  id={`dc-admins-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={adminUserInput}
                  onChange={(e) => setAdminUserInput(e.target.value)}
                  placeholder="Comma-separated snowflakes"
                />
              </AppField>
              <AppField htmlFor={`dc-staff-roles-${siteId}`} label="Staff Role IDs">
                <input
                  id={`dc-staff-roles-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={staffRoleInput}
                  onChange={(e) => setStaffRoleInput(e.target.value)}
                  placeholder="Comma-separated snowflakes"
                />
              </AppField>
              <AppField htmlFor={`dc-trusted-roles-${siteId}`} label="Trusted Role IDs">
                <input
                  id={`dc-trusted-roles-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={trustedRoleInput}
                  onChange={(e) => setTrustedRoleInput(e.target.value)}
                  placeholder="Comma-separated snowflakes"
                />
              </AppField>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                gap: 10,
                alignItems: 'end',
              }}
            >
              <AppField htmlFor={`dc-terms-${siteId}`} label="Forbidden Terms (comma-separated)">
                <input
                  id={`dc-terms-${siteId}`}
                  type="text"
                  className="ww-field-input"
                  value={forbiddenTermsInput}
                  onChange={(e) => setForbiddenTermsInput(e.target.value)}
                  placeholder="e.g. rival-brand, internal-codename"
                />
              </AppField>
              <AppField htmlFor={`dc-debounce-${siteId}`} label="Debounce (s)">
                <input
                  id={`dc-debounce-${siteId}`}
                  type="number"
                  className="ww-field-input"
                  min={5}
                  max={300}
                  value={debounceSecs}
                  onChange={(e) => setDebounceSecs(e.target.value)}
                />
              </AppField>
              <AppField htmlFor={`dc-maxhold-${siteId}`} label="Max Hold (s)">
                <input
                  id={`dc-maxhold-${siteId}`}
                  type="number"
                  className="ww-field-input"
                  min={5}
                  max={600}
                  value={maxHoldSecs}
                  onChange={(e) => setMaxHoldSecs(e.target.value)}
                />
              </AppField>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <AppActionButton
                type="submit"
                variant="primary"
                size="sm"
                disabled={saveBot.isPending}
              >
                {saveBot.isPending
                  ? 'Saving...'
                  : editingBotId !== null
                    ? 'Save Discord Bot'
                    : 'Add Discord Bot (paused)'}
              </AppActionButton>
              <AppActionButton variant="secondary" size="sm" onClick={resetForm}>
                Cancel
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
              <span>Add Discord Bot</span>
            </AppActionButton>
          </div>
        )
      )}

      {siteId > 0 && (
        <CommunityModerationPolicy workspaceId={workspaceId} siteId={siteId} channel="discord" />
      )}

      <AppBanner tone="info" role="note">
        <div>
          <strong>Least-privilege setup:</strong> Enable <code>MESSAGE_CONTENT</code> in the Discord
          Developer Portal, place the bot role below staff and above regular members, and attach it
          to <code>{siteDomain || 'this product'}</code>. New bots start <code>paused</code>.
          <br />
          <strong>Required permissions:</strong> Standard channels use 7 permissions (View Channel,
          Read Message History, Send Messages, Send Messages in Threads, Manage Messages, Manage
          Threads, Moderate Members). The Ticket Panel channel additionally needs{' '}
          <code>Create Private Threads</code> (6 ticket-panel permissions total, no{' '}
          <code>Administrator</code>).
        </div>
      </AppBanner>
    </div>
  );
}
