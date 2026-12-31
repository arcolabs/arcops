import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import { discordBots, inboxMessages, inboxThreads, type InboxChannelContext } from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import { emitSiteEvent } from '@/lib/events/emit';
import { maybeAutoEnqueueDraftReplyJob } from '@/lib/agent-jobs';
import { publish } from '@/lib/inbox-bus';
import { retireInboxThreadInTx } from '@/lib/inbox-thread-retire';
import {
  addThreadMember,
  archiveAndLockThread,
  createPrivateThread,
  editOriginalInteractionResponse,
  respondToInteraction,
  sanitizeDiscordThreadName,
  sendChannelMessage,
  type DiscordActionRowComponent,
  type DiscordClientOptions,
  type DiscordEmbed,
  type DiscordInteraction,
  type DiscordInteractionComponentData,
} from '@/lib/discord/client';
import { isDiscordStaff, type DiscordBotPolicyConfig } from '@/lib/discord/ingest-rules';
import type { DiscordDbHandle } from '@/lib/discord/ingest';

export const TICKET_PANEL_OPEN_CUSTOM_ID = 'arcops:ticket:open';
export const TICKET_MODAL_SUBMIT_CUSTOM_ID = 'arcops:ticket:modal';
export const TICKET_CLOSE_CUSTOM_ID = 'arcops:ticket:close';
export const TICKET_MODAL_ISSUE_TYPE_ID = 'issue_type';
export const TICKET_MODAL_DESCRIPTION_ID = 'description';
export const TICKET_MODAL_TASK_ID = 'task_id';

export const DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT = 3;
export const DISCORD_INTERACTION_TYPE_MODAL_SUBMIT = 5;

export const DISCORD_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE = 4;
export const DISCORD_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE = 5;
export const DISCORD_CALLBACK_MODAL = 9;

export const DISCORD_MESSAGE_FLAG_EPHEMERAL = 1 << 6;

export const DEFAULT_TICKET_PANEL_TITLE = 'Support Tickets';
export const DEFAULT_TICKET_PANEL_DESCRIPTION =
  'Need private help with your account, billing, or API usage? Click below to open a private ticket thread visible only to you and our support team.';
export const DEFAULT_TICKET_PANEL_BUTTON_LABEL = 'Create Ticket';

const TICKET_EMBED_COLOR = 0x5865f2;
const TICKET_CLOSE_RE = /^arcops:ticket:close(?::(\d{15,22}))?$/;

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function buildBotPolicyFromRow(bot: typeof discordBots.$inferSelect): DiscordBotPolicyConfig {
  return {
    botUserId: bot.botUid,
    guildId: bot.guildId,
    ticketCategoryIds: asStringArray(bot.ticketCategoryIdsJson),
    forumChannelIds: asStringArray(bot.forumChannelIdsJson),
    publicChannelIds: asStringArray(bot.publicChannelIdsJson),
    guardOnlyChannelIds: asStringArray(bot.guardOnlyChannelIdsJson),
    ticketPanelChannelId: bot.ticketPanelChannelId,
    staffRoleIds: asStringArray(bot.staffRoleIdsJson),
    trustedRoleIds: asStringArray(bot.trustedRoleIdsJson),
    adminDiscordUserIds: asStringArray(bot.adminDiscordUserIdsJson),
  };
}

export function buildTicketPanelPayload(
  opts: {
    title?: string;
    description?: string;
    buttonLabel?: string;
  } = {},
): { embeds: DiscordEmbed[]; components: DiscordActionRowComponent[] } {
  const title = (opts.title?.trim() || DEFAULT_TICKET_PANEL_TITLE).slice(0, 256);
  const description = (opts.description?.trim() || DEFAULT_TICKET_PANEL_DESCRIPTION).slice(0, 4000);
  const buttonLabel = (opts.buttonLabel?.trim() || DEFAULT_TICKET_PANEL_BUTTON_LABEL).slice(0, 80);

  return {
    embeds: [
      {
        title,
        description,
        color: TICKET_EMBED_COLOR,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: buttonLabel,
            custom_id: TICKET_PANEL_OPEN_CUSTOM_ID,
          },
        ],
      },
    ],
  };
}

export function buildTicketOpenModalPayload(): { type: number; data: Record<string, unknown> } {
  return {
    type: DISCORD_CALLBACK_MODAL,
    data: {
      custom_id: TICKET_MODAL_SUBMIT_CUSTOM_ID,
      title: 'Open Support Ticket',
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: TICKET_MODAL_ISSUE_TYPE_ID,
              style: 1,
              label: 'Issue type',
              placeholder: 'e.g. Billing, API Error, Account Access',
              min_length: 2,
              max_length: 80,
              required: true,
            },
          ],
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: TICKET_MODAL_DESCRIPTION_ID,
              style: 2,
              label: 'Description',
              placeholder: 'Describe your issue with relevant details',
              min_length: 5,
              max_length: 2000,
              required: true,
            },
          ],
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: TICKET_MODAL_TASK_ID,
              style: 1,
              label: 'Task ID (optional)',
              placeholder: 'Optional task or request ID',
              max_length: 128,
              required: false,
            },
          ],
        },
      ],
    },
  };
}

export function buildTicketSummaryPayload(params: {
  userId: string;
  issueType: string;
  description: string;
  taskId: string | null;
  threadId: string;
}): { content: string; embeds: DiscordEmbed[]; components: DiscordActionRowComponent[] } {
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Issue Type', value: params.issueType.slice(0, 256), inline: true },
  ];
  if (params.taskId) {
    fields.push({ name: 'Task ID', value: params.taskId.slice(0, 256), inline: true });
  }
  fields.push({ name: 'Description', value: params.description.slice(0, 1024), inline: false });

  return {
    content: `<@${params.userId}> Your private support ticket is open. Our team will respond in this thread.`,
    embeds: [
      {
        title: 'Support Ticket',
        color: TICKET_EMBED_COLOR,
        fields,
        footer: { text: `Ticket Thread ${params.threadId}` },
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 4,
            label: 'Close Ticket',
            custom_id: TICKET_CLOSE_CUSTOM_ID,
          },
        ],
      },
    ],
  };
}

function collectModalTextInputs(
  nodes: readonly DiscordInteractionComponentData[] | undefined,
  out: Map<string, string>,
): void {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (node.custom_id && typeof node.value === 'string') {
      out.set(node.custom_id, node.value);
    }
    if (node.component) {
      collectModalTextInputs([node.component], out);
    }
    if (Array.isArray(node.components)) {
      collectModalTextInputs(node.components, out);
    }
  }
}

export function extractTicketModalValues(interaction: DiscordInteraction): {
  issueType: string;
  description: string;
  taskId: string | null;
} {
  const map = new Map<string, string>();
  collectModalTextInputs(interaction.data?.components, map);
  const issueType = (map.get(TICKET_MODAL_ISSUE_TYPE_ID) ?? '').trim();
  const description = (map.get(TICKET_MODAL_DESCRIPTION_ID) ?? '').trim();
  const rawTaskId = (map.get(TICKET_MODAL_TASK_ID) ?? '').trim();
  return {
    issueType,
    description,
    taskId: rawTaskId.length > 0 ? rawTaskId : null,
  };
}

export function parseCloseTicketCustomId(customId: string): {
  matched: boolean;
  threadId: string | null;
} {
  const m = TICKET_CLOSE_RE.exec(customId);
  if (!m) return { matched: false, threadId: null };
  return { matched: true, threadId: m[1] ?? null };
}

export function formatTicketThreadName(
  issueType: string,
  username: string | null,
  userId: string,
): string {
  const slugIssue = issueType
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const slugUser = (username || userId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const parts = ['ticket', slugIssue || 'support', slugUser || userId.slice(-6)];
  return sanitizeDiscordThreadName(parts.join('-'), 'ticket-support');
}

export function formatTicketInboxBody(params: {
  issueType: string;
  description: string;
  taskId: string | null;
}): string {
  const lines = [`Issue Type: ${params.issueType}`];
  if (params.taskId) {
    lines.push(`Task ID: ${params.taskId}`);
  }
  lines.push('', params.description);
  return lines.join('\n');
}

export async function publishTicketPanel(params: {
  token: string;
  channelId: string;
  title?: string;
  description?: string;
  buttonLabel?: string;
  clientOpts?: DiscordClientOptions;
}): Promise<{ channelId: string; messageId: string }> {
  const payload = buildTicketPanelPayload({
    title: params.title,
    description: params.description,
    buttonLabel: params.buttonLabel,
  });
  const sent = await sendChannelMessage(params.token, params.channelId, payload, params.clientOpts);
  const msgId = sent[sent.length - 1]?.id ?? '';
  return { channelId: params.channelId, messageId: msgId };
}

export interface DiscordTicketHooks {
  emitEventFn?: typeof emitSiteEvent;
  autoDraftFn?: typeof maybeAutoEnqueueDraftReplyJob;
  publishFn?: typeof publish;
  closeInboxThreadFn?: (siteId: number, threadId: number, now: Date) => Promise<void>;
}

async function emitEphemeralError(
  interaction: DiscordInteraction,
  message: string,
  clientOpts?: DiscordClientOptions,
): Promise<void> {
  await respondToInteraction(
    interaction.id,
    interaction.token,
    {
      type: DISCORD_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: message,
        flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
      },
    },
    clientOpts,
  );
}

export async function ingestDiscordTicketThreadToInbox(params: {
  db: DiscordDbHandle;
  bot: typeof discordBots.$inferSelect;
  threadId: string;
  threadName: string;
  parentChannelId: string;
  userId: string;
  username: string | null;
  issueType: string;
  description: string;
  taskId: string | null;
  summaryMessageId: string;
  now: Date;
  emitSideEffects?: boolean;
  hooks?: DiscordTicketHooks;
}): Promise<{ inboxThreadId: number; inboxMessageId: number | null; created: boolean }> {
  const conversationKey = `dc:ticket:${params.threadId}`;
  const senderHandle = params.username
    ? `@${params.username.replace(/^@/, '')}`
    : `dc:${params.userId}`;
  const bodyText = formatTicketInboxBody({
    issueType: params.issueType,
    description: params.description,
    taskId: params.taskId,
  });
  const subject = `Discord Ticket — ${params.issueType.slice(0, 80)} (${senderHandle})`;
  const snippet = bodyText.slice(0, 500);
  const externalId = `dc:${params.bot.botUid}:${params.threadId}:${params.summaryMessageId || 'ticket-open'}`;
  const channelContext: InboxChannelContext = {
    guild_id: params.bot.guildId,
    channel_id: params.threadId,
    parent_channel_id: params.parentChannelId,
    channel_name: params.threadName,
    thread_id: params.threadId,
    is_thread: true,
    bot_id: params.bot.id,
    last_inbound_message_id: params.summaryMessageId || null,
  };

  const txRes = await params.db.transaction(async (tx) => {
    const lockKey = `dc-thread:${params.bot.siteId}:${conversationKey}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    const [existing] = await tx
      .select({ id: inboxThreads.id })
      .from(inboxThreads)
      .where(
        and(
          eq(inboxThreads.siteId, params.bot.siteId),
          eq(inboxThreads.channel, 'discord'),
          eq(inboxThreads.conversationKey, conversationKey),
          inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
        ),
      )
      .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      .limit(1);

    let inboxThreadId: number;
    let created = false;
    if (existing) {
      inboxThreadId = existing.id;
    } else {
      const [insertedThread] = await tx
        .insert(inboxThreads)
        .values({
          siteId: params.bot.siteId,
          channel: 'discord',
          visibility: 'private',
          conversationKey,
          externalSenderId: params.userId,
          externalSenderHandle: senderHandle,
          channelContextJson: channelContext,
          subject,
          participantEmailsJson: [],
          status: 'open',
          unreadForOps: true,
          lastMessageAt: params.now,
          createdAt: params.now,
        })
        .returning({ id: inboxThreads.id });
      inboxThreadId = insertedThread.id;
      created = true;
    }

    const [insertedMsg] = await tx
      .insert(inboxMessages)
      .values({
        threadId: inboxThreadId,
        siteId: params.bot.siteId,
        externalId,
        direction: 'inbound',
        fromEmail: null,
        fromName: senderHandle,
        senderHandle,
        toEmailsJson: null,
        ccEmailsJson: [],
        subject,
        snippet,
        bodyText,
        bodyHtml: null,
        channelMetaJson: {
          dc_guild_id: params.bot.guildId,
          dc_channel_id: params.threadId,
          dc_parent_channel_id: params.parentChannelId,
          dc_thread_id: params.threadId,
          dc_message_id: params.summaryMessageId || null,
          dc_user_id: params.userId,
          dc_username: params.username,
          visibility: 'private',
          ticket_issue_type: params.issueType,
          ...(params.taskId ? { ticket_task_id: params.taskId } : {}),
        },
        receivedAt: params.now,
        createdAt: params.now,
      })
      .onConflictDoNothing({ target: inboxMessages.externalId })
      .returning({ id: inboxMessages.id });

    return { inboxThreadId, inboxMessageId: insertedMsg?.id ?? null, created };
  });

  if (params.emitSideEffects !== false && txRes.inboxMessageId !== null) {
    const publishFn = params.hooks?.publishFn ?? publish;
    const emitFn = params.hooks?.emitEventFn ?? emitSiteEvent;
    const autoDraftFn = params.hooks?.autoDraftFn ?? maybeAutoEnqueueDraftReplyJob;

    try {
      const [row] = (await params.db.execute(sql`
        SELECT count(*)::int AS unread
          FROM inbox_threads
         WHERE site_id = ${params.bot.siteId}
           AND unread_for_ops = true
           AND status <> 'closed'
      `)) as unknown as Array<{ unread: number }>;
      publishFn(params.bot.siteId, {
        type: 'thread_new',
        siteId: params.bot.siteId,
        threadId: txRes.inboxThreadId,
        unreadCount: Number(row?.unread ?? 0),
      });
    } catch {
      // Non-fatal UI notification failure.
    }

    try {
      await emitFn(params.bot.siteId, 'inbox.message.received', {
        threadId: txRes.inboxThreadId,
        messageId: txRes.inboxMessageId,
        channel: 'discord',
        visibility: 'private',
        fromEmail: '',
        fromName: senderHandle,
        senderHandle,
        subject,
        snippet: bodyText.slice(0, 600),
      });
    } catch (err) {
      console.error(
        `[discord/tickets] emit message.received failed site=${params.bot.siteId} thread=${txRes.inboxThreadId}: ${(err as Error).message}`,
      );
    }

    try {
      await autoDraftFn(
        params.db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
        {
          siteId: params.bot.siteId,
          threadId: txRes.inboxThreadId,
          triggerMessageId: txRes.inboxMessageId,
        },
      );
    } catch (err) {
      console.error(
        `[discord/tickets] auto-draft enqueue failed site=${params.bot.siteId} thread=${txRes.inboxThreadId}: ${(err as Error).message}`,
      );
    }
  }

  return txRes;
}

export interface HandleDiscordInteractionResult {
  handled: boolean;
  action: 'ignored' | 'open_modal' | 'ticket_created' | 'ticket_closed' | 'error_responded';
  discordThreadId?: string;
  inboxThreadId?: number;
  reason?: string;
}

export async function handleDiscordInteraction(
  botId: number,
  interaction: DiscordInteraction,
  deps: {
    db?: DiscordDbHandle;
    clientOpts?: DiscordClientOptions;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    now?: Date;
    emitSideEffects?: boolean;
    ticketHooks?: DiscordTicketHooks;
  } = {},
): Promise<HandleDiscordInteractionResult> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();
  const decryptFn = deps.decryptTokenFn ?? decrypt;

  if (!interaction?.id || !interaction?.token) {
    return { handled: false, action: 'ignored', reason: 'missing_interaction_identity' };
  }

  const [bot] = await db.select().from(discordBots).where(eq(discordBots.id, botId)).limit(1);
  if (!bot) {
    return { handled: false, action: 'ignored', reason: 'bot_not_found' };
  }
  if (bot.status !== 'active') {
    return { handled: false, action: 'ignored', reason: 'bot_paused' };
  }
  if (!interaction.guild_id || interaction.guild_id !== bot.guildId) {
    return { handled: false, action: 'ignored', reason: 'wrong_guild' };
  }

  const customId = interaction.data?.custom_id ?? '';
  const caller = interaction.member?.user ?? interaction.user;
  const callerId = caller?.id ?? '';
  const callerUsername = caller?.username ?? null;
  const memberRoles = asStringArray(interaction.member?.roles);
  const policy = buildBotPolicyFromRow(bot);

  // 1. "Create Ticket" panel button -> open ticket modal
  if (
    interaction.type === DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT &&
    customId === TICKET_PANEL_OPEN_CUSTOM_ID
  ) {
    if (!bot.ticketPanelChannelId) {
      await emitEphemeralError(
        interaction,
        'Support tickets are not configured yet. Please contact an administrator.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'panel_channel_missing' };
    }
    await respondToInteraction(
      interaction.id,
      interaction.token,
      buildTicketOpenModalPayload(),
      deps.clientOpts,
    );
    return { handled: true, action: 'open_modal' };
  }

  // 2. Ticket modal submit -> create private thread (invitable: false), add user, post embed, ingest to Inbox
  if (
    interaction.type === DISCORD_INTERACTION_TYPE_MODAL_SUBMIT &&
    customId === TICKET_MODAL_SUBMIT_CUSTOM_ID
  ) {
    if (!callerId) {
      await emitEphemeralError(
        interaction,
        'Could not identify your Discord account for this ticket.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'missing_caller' };
    }
    if (!bot.ticketPanelChannelId) {
      await emitEphemeralError(
        interaction,
        'Support tickets are not configured yet. Please contact an administrator.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'panel_channel_missing' };
    }
    const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) {
      await emitEphemeralError(
        interaction,
        'Support ticket service is temporarily unavailable.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'token_decrypt_failed' };
    }

    const { issueType, description, taskId } = extractTicketModalValues(interaction);
    if (!issueType || !description) {
      await emitEphemeralError(
        interaction,
        'Please provide both an issue type and a description.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'missing_modal_fields' };
    }

    // Acknowledge immediately to stay well inside Discord's 3-second interaction deadline.
    await respondToInteraction(
      interaction.id,
      interaction.token,
      {
        type: DISCORD_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
      },
      deps.clientOpts,
    );

    const appId = interaction.application_id || bot.applicationId || bot.botUid;
    try {
      const threadName = formatTicketThreadName(issueType, callerUsername, callerId);
      const thread = await createPrivateThread(
        token,
        bot.ticketPanelChannelId,
        { name: threadName },
        deps.clientOpts,
      );

      await addThreadMember(token, thread.id, callerId, deps.clientOpts);

      const summaryPayload = buildTicketSummaryPayload({
        userId: callerId,
        issueType,
        description,
        taskId,
        threadId: thread.id,
      });
      const sentMsgs = await sendChannelMessage(token, thread.id, summaryPayload, deps.clientOpts);
      const summaryMessageId = sentMsgs[0]?.id ?? '';

      const ingested = await ingestDiscordTicketThreadToInbox({
        db,
        bot,
        threadId: thread.id,
        threadName: thread.name || threadName,
        parentChannelId: bot.ticketPanelChannelId,
        userId: callerId,
        username: callerUsername,
        issueType,
        description,
        taskId,
        summaryMessageId,
        now,
        emitSideEffects: deps.emitSideEffects,
        hooks: deps.ticketHooks,
      });

      await editOriginalInteractionResponse(
        appId,
        interaction.token,
        {
          content: `Your private ticket has been created: <#${thread.id}>`,
        },
        deps.clientOpts,
      );

      return {
        handled: true,
        action: 'ticket_created',
        discordThreadId: thread.id,
        inboxThreadId: ingested.inboxThreadId,
      };
    } catch (err) {
      console.error(
        `[discord/tickets] create ticket failed bot=${bot.id} user=${callerId}: ${(err as Error).message}`,
      );
      await editOriginalInteractionResponse(
        appId,
        interaction.token,
        {
          content:
            'Failed to create your private ticket thread. Please try again or contact staff.',
        },
        deps.clientOpts,
      ).catch(() => undefined);
      return { handled: true, action: 'error_responded', reason: 'ticket_create_failed' };
    }
  }

  // 3. "Close Ticket" button -> authorize opener or staff, close Inbox thread, lock & archive Discord thread
  const closeMatch =
    interaction.type === DISCORD_INTERACTION_TYPE_MESSAGE_COMPONENT
      ? parseCloseTicketCustomId(customId)
      : { matched: false, threadId: null };
  if (closeMatch.matched) {
    const discordThreadId = interaction.channel_id ?? '';
    if (!discordThreadId) {
      await emitEphemeralError(
        interaction,
        'Could not determine the ticket thread to close.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'missing_channel_id' };
    }
    if (closeMatch.threadId && closeMatch.threadId !== discordThreadId) {
      await emitEphemeralError(
        interaction,
        'This close button does not match the current ticket thread.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'thread_id_mismatch' };
    }

    const conversationKey = `dc:ticket:${discordThreadId}`;
    const [thread] = await db
      .select({
        id: inboxThreads.id,
        status: inboxThreads.status,
        externalSenderId: inboxThreads.externalSenderId,
      })
      .from(inboxThreads)
      .where(
        and(
          eq(inboxThreads.siteId, bot.siteId),
          eq(inboxThreads.channel, 'discord'),
          eq(inboxThreads.conversationKey, conversationKey),
        ),
      )
      .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
      .limit(1);

    const staff = Boolean(callerId) && isDiscordStaff(callerId, memberRoles, policy);
    const isOpener = Boolean(callerId && thread?.externalSenderId === callerId);
    if (!staff && !isOpener) {
      await emitEphemeralError(
        interaction,
        'Only the ticket creator or support staff can close this ticket.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'forbidden' };
    }

    const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) {
      await emitEphemeralError(
        interaction,
        'Could not close ticket right now due to a bot configuration issue.',
        deps.clientOpts,
      );
      return { handled: true, action: 'error_responded', reason: 'token_decrypt_failed' };
    }

    await respondToInteraction(
      interaction.id,
      interaction.token,
      {
        type: DISCORD_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
      },
      deps.clientOpts,
    );

    const appId = interaction.application_id || bot.applicationId || bot.botUid;
    try {
      if (thread && thread.status !== 'closed' && thread.status !== 'spam') {
        if (deps.ticketHooks?.closeInboxThreadFn) {
          await deps.ticketHooks.closeInboxThreadFn(bot.siteId, thread.id, now);
        } else {
          await db.transaction(async (tx) => {
            await retireInboxThreadInTx(tx, {
              siteId: bot.siteId,
              threadId: thread.id,
              status: 'closed',
              now,
            });
          });
          if (deps.emitSideEffects !== false) {
            const publishFn = deps.ticketHooks?.publishFn ?? publish;
            try {
              const [row] = (await db.execute(sql`
                SELECT count(*)::int AS unread
                  FROM inbox_threads
                 WHERE site_id = ${bot.siteId}
                   AND unread_for_ops = true
                   AND status <> 'closed'
              `)) as unknown as Array<{ unread: number }>;
              publishFn(bot.siteId, {
                type: 'thread_updated',
                siteId: bot.siteId,
                threadId: thread.id,
                unreadCount: Number(row?.unread ?? 0),
              });
            } catch {
              // Non-fatal UI notification failure.
            }
          }
        }
      }

      await archiveAndLockThread(token, discordThreadId, deps.clientOpts);

      await editOriginalInteractionResponse(
        appId,
        interaction.token,
        {
          content: 'Ticket closed and archived.',
        },
        deps.clientOpts,
      );

      return {
        handled: true,
        action: 'ticket_closed',
        discordThreadId,
        inboxThreadId: thread?.id,
      };
    } catch (err) {
      console.error(
        `[discord/tickets] close ticket failed bot=${bot.id} thread=${discordThreadId}: ${(err as Error).message}`,
      );
      await editOriginalInteractionResponse(
        appId,
        interaction.token,
        {
          content: 'Failed to lock and archive this ticket thread. Please check bot permissions.',
        },
        deps.clientOpts,
      ).catch(() => undefined);
      return { handled: true, action: 'error_responded', reason: 'ticket_close_failed' };
    }
  }

  return { handled: false, action: 'ignored', reason: 'unhandled_interaction' };
}

/**
 * Best-effort bidirectional close sync: when an agent closes a private Discord
 * ticket thread from ArcOps Inbox, also lock & archive the Discord thread.
 * Never throws so Inbox closing is never blocked by transient Discord outages.
 */
export async function archiveDiscordTicketThread(params: {
  siteId: number;
  threadId: number;
  db?: DiscordDbHandle;
  clientOpts?: DiscordClientOptions;
  decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
}): Promise<{ archived: boolean; reason?: string }> {
  const db = params.db ?? systemDb;
  const decryptFn = params.decryptTokenFn ?? decrypt;

  try {
    const [thread] = await db
      .select({
        id: inboxThreads.id,
        siteId: inboxThreads.siteId,
        channel: inboxThreads.channel,
        visibility: inboxThreads.visibility,
        conversationKey: inboxThreads.conversationKey,
        channelContextJson: inboxThreads.channelContextJson,
      })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, params.threadId), eq(inboxThreads.siteId, params.siteId)))
      .limit(1);

    if (!thread) return { archived: false, reason: 'thread_not_found' };
    if (thread.channel !== 'discord') return { archived: false, reason: 'not_discord_channel' };

    const ctx = (thread.channelContextJson ?? null) as InboxChannelContext | null;
    const isTicketThread =
      thread.visibility === 'private' &&
      ctx?.is_thread === true &&
      typeof ctx?.thread_id === 'string' &&
      ctx.thread_id.length > 0 &&
      (thread.conversationKey?.startsWith('dc:ticket:') ?? false);

    if (!isTicketThread || !ctx?.thread_id) {
      return { archived: false, reason: 'not_discord_private_ticket_thread' };
    }

    const [bot] = ctx.bot_id
      ? await db
          .select()
          .from(discordBots)
          .where(and(eq(discordBots.id, ctx.bot_id), eq(discordBots.siteId, params.siteId)))
          .limit(1)
      : await db
          .select()
          .from(discordBots)
          .where(and(eq(discordBots.siteId, params.siteId), eq(discordBots.status, 'active')))
          .orderBy(desc(discordBots.id))
          .limit(1);

    if (!bot) return { archived: false, reason: 'bot_not_found' };
    if (ctx.guild_id && ctx.guild_id !== bot.guildId) {
      return { archived: false, reason: 'guild_mismatch' };
    }

    const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) return { archived: false, reason: 'token_decrypt_failed' };

    await archiveAndLockThread(token, ctx.thread_id, params.clientOpts);
    return { archived: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[discord/tickets] archive sync failed site=${params.siteId} thread=${params.threadId}: ${message}`,
    );
    return { archived: false, reason: message.slice(0, 200) };
  }
}
