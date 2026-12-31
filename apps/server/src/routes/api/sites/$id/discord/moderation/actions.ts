import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentJobs,
  discordBots,
  discordInboundBuffers,
  discordModerationActions,
  discordModerationOverrides,
  inboxDrafts,
  inboxThreads,
  sites,
} from '@/db/schema';
import {
  ApiError,
  badRequest,
  methodNotAllowed,
  sendApiError,
  withApiErrorBoundary,
} from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import {
  banGuildMember,
  bulkDeleteChannelMessages,
  deleteChannelOrThread,
  getChannel,
  timeoutGuildMember,
  type DiscordClientOptions,
} from '@/lib/discord/client';
import { collectRecentDiscordUserMessageIds, TIMEOUT_24H_MS } from '@/lib/discord/moderation';
import { emitSiteEvent } from '@/lib/events/emit';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const snowflakeSchema = z
  .string()
  .trim()
  .regex(/^\d{1,32}$/, 'Must be a valid Discord snowflake ID.');

const postActionSchema = z.object({
  action: z.enum(['unmute', 'ban', 'delete_and_mute', 'delete_thread', 'trust']),
  discord_user_id: snowflakeSchema.optional(),
  discord_username: z.string().trim().max(128).optional().nullable(),
  bot_id: z.number().int().positive().safe().optional(),
  guild_id: snowflakeSchema.optional(),
  channel_id: snowflakeSchema.optional(),
  thread_id_external: snowflakeSchema.optional(),
  thread_id: z.number().int().positive().safe().optional(),
  message_ids: z.array(snowflakeSchema).max(100).optional(),
  reason: z.string().trim().max(500).optional().nullable(),
  delete_message_seconds: z.number().int().min(0).max(604_800).optional(),
  revert_action_id: z.number().int().positive().safe().optional(),
});

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

function serializeAction(row: typeof discordModerationActions.$inferSelect) {
  return {
    id: row.id,
    org_id: row.orgId,
    site_id: row.siteId,
    bot_id: row.botId,
    guild_id: row.guildId,
    channel_id: row.channelId,
    thread_id_external: row.threadIdExternal,
    discord_user_id: row.discordUserId,
    discord_username: row.discordUsername,
    inbox_thread_id: row.inboxThreadId,
    kind: row.kind,
    action: row.action,
    status: row.status,
    deleted_message_ids: Array.isArray(row.deletedMessageIdsJson) ? row.deletedMessageIdsJson : [],
    notice_channel_id: row.noticeChannelId,
    notice_message_id: row.noticeMessageId,
    notice_delete_after: row.noticeDeleteAfter ? row.noticeDeleteAfter.toISOString() : null,
    notice_deleted_at: row.noticeDeletedAt ? row.noticeDeletedAt.toISOString() : null,
    decision_intent: row.decisionIntent,
    decision_confidence: row.decisionConfidence,
    reason: row.reason,
    actor_email: row.actorEmail,
    reverted_at: row.revertedAt ? row.revertedAt.toISOString() : null,
    reverted_by_email: row.revertedByEmail,
    created_at: row.createdAt.toISOString(),
  };
}

function serializeOverride(row: typeof discordModerationOverrides.$inferSelect) {
  return {
    id: row.id,
    org_id: row.orgId,
    site_id: row.siteId,
    discord_user_id: row.discordUserId,
    discord_username: row.discordUsername,
    override: row.override,
    reason: row.reason,
    created_by_email: row.createdByEmail,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

const TIMEOUT_ACTION_TYPES = [
  'delete_and_timeout_24h',
  'delete_thread_and_timeout_24h',
  'manual_delete_timeout',
  'manual_delete_thread',
] as const;

class SiteMovedError extends Error {
  constructor() {
    super('site_org_changed');
  }
}

class BotRemovedError extends Error {
  constructor() {
    super('discord_bot_not_found');
  }
}

async function lockSiteForOrg(
  tx: Parameters<Parameters<typeof systemDb.transaction>[0]>[0],
  siteId: number,
  orgId: string,
): Promise<void> {
  const [locked] = await tx
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
    .for('key share')
    .limit(1);
  if (!locked) {
    throw new SiteMovedError();
  }
}

async function lockBotForOrg(
  tx: Parameters<Parameters<typeof systemDb.transaction>[0]>[0],
  botId: number,
  siteId: number,
  orgId: string,
): Promise<void> {
  const [locked] = await tx
    .select({ id: discordBots.id })
    .from(discordBots)
    .where(
      and(eq(discordBots.id, botId), eq(discordBots.siteId, siteId), eq(discordBots.orgId, orgId)),
    )
    .for('key share')
    .limit(1);
  if (!locked) {
    throw new BotRemovedError();
  }
}

function configuredBotChannelIds(bot: typeof discordBots.$inferSelect): Set<string> {
  const ids = new Set<string>();
  for (const id of asStringIdList(bot.publicChannelIdsJson)) ids.add(id);
  for (const id of asStringIdList(bot.forumChannelIdsJson)) ids.add(id);
  for (const id of asStringIdList(bot.guardOnlyChannelIdsJson)) ids.add(id);
  for (const id of asStringIdList(bot.ticketCategoryIdsJson)) ids.add(id);
  return ids;
}

const DISCORD_THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);

export function createDiscordModerationActionsHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    timeoutGuildMemberFn?: typeof timeoutGuildMember;
    banGuildMemberFn?: typeof banGuildMember;
    bulkDeleteChannelMessagesFn?: typeof bulkDeleteChannelMessages;
    deleteChannelOrThreadFn?: typeof deleteChannelOrThread;
    getChannelFn?: typeof getChannel;
    emitEventFn?: typeof emitSiteEvent;
    clientOpts?: DiscordClientOptions;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const decryptFn = deps.decryptTokenFn ?? decrypt;
  const timeoutFn = deps.timeoutGuildMemberFn ?? timeoutGuildMember;
  const banFn = deps.banGuildMemberFn ?? banGuildMember;
  const bulkDeleteFn = deps.bulkDeleteChannelMessagesFn ?? bulkDeleteChannelMessages;
  const deleteThreadFn = deps.deleteChannelOrThreadFn ?? deleteChannelOrThread;
  const getChannelFn = deps.getChannelFn ?? getChannel;
  const emitFn = deps.emitEventFn ?? emitSiteEvent;
  const verifySite =
    deps.verifySiteAccess ??
    (async (req: any, res: any, siteId: number) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        await tdb.assertSiteInOrg(siteId);
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
        return methodNotAllowed(res, ['GET', 'POST', 'DELETE']);
      }

      const siteId = Number(req.query.id);
      if (!Number.isSafeInteger(siteId) || siteId <= 0) {
        return badRequest(res, { code: 'invalid_site_id', message: 'Invalid site id.' });
      }

      const orgId = await verifySite(req, res, siteId);
      if (!orgId) return;

      if (req.method === 'GET') {
        const rawThreadId = req.query.thread_id;
        const rawDiscordUserId =
          typeof req.query.discord_user_id === 'string' ? req.query.discord_user_id.trim() : '';
        const rawKind = typeof req.query.kind === 'string' ? req.query.kind.trim() : '';
        const rawLimit = Number(req.query.limit ?? 50);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
          : 50;

        const actionPreds = [
          eq(discordModerationActions.orgId, orgId),
          eq(discordModerationActions.siteId, siteId),
        ];
        const overridePreds = [
          eq(discordModerationOverrides.orgId, orgId),
          eq(discordModerationOverrides.siteId, siteId),
        ];

        if (rawThreadId !== undefined && rawThreadId !== '') {
          const threadId = Number(rawThreadId);
          if (!Number.isSafeInteger(threadId) || threadId <= 0) {
            return badRequest(res, { code: 'invalid_thread_id', message: 'Invalid thread_id.' });
          }
          actionPreds.push(eq(discordModerationActions.inboxThreadId, threadId));
        }

        if (rawDiscordUserId !== '') {
          if (!/^\d{1,32}$/.test(rawDiscordUserId)) {
            return badRequest(res, {
              code: 'invalid_discord_user_id',
              message: 'Invalid discord_user_id.',
            });
          }
          actionPreds.push(eq(discordModerationActions.discordUserId, rawDiscordUserId));
          overridePreds.push(eq(discordModerationOverrides.discordUserId, rawDiscordUserId));
        }

        if (
          rawKind === 'pii_redaction' ||
          rawKind === 'competitor_spam' ||
          rawKind === 'guard_only_thread' ||
          rawKind === 'manual_action'
        ) {
          actionPreds.push(eq(discordModerationActions.kind, rawKind));
        }

        const [actionRows, overrideRows] = await Promise.all([
          db
            .select()
            .from(discordModerationActions)
            .where(and(...actionPreds))
            .orderBy(desc(discordModerationActions.createdAt), desc(discordModerationActions.id))
            .limit(limit),
          db
            .select()
            .from(discordModerationOverrides)
            .where(and(...overridePreds))
            .orderBy(desc(discordModerationOverrides.updatedAt))
            .limit(limit),
        ]);

        return res.status(200).json({
          actions: actionRows.map(serializeAction),
          overrides: overrideRows.map(serializeOverride),
        });
      }

      if (req.method === 'DELETE') {
        const rawDiscordUserId =
          typeof (req.query.discord_user_id ?? req.body?.discord_user_id) === 'string'
            ? String(req.query.discord_user_id ?? req.body?.discord_user_id).trim()
            : '';
        if (!/^\d{1,32}$/.test(rawDiscordUserId)) {
          return badRequest(res, {
            code: 'invalid_discord_user_id',
            message: 'Invalid discord_user_id.',
          });
        }

        const [deleted] = await db
          .delete(discordModerationOverrides)
          .where(
            and(
              eq(discordModerationOverrides.orgId, orgId),
              eq(discordModerationOverrides.siteId, siteId),
              eq(discordModerationOverrides.discordUserId, rawDiscordUserId),
            ),
          )
          .returning();

        if (deleted) {
          void auditFn({
            req,
            action: 'discord.moderation.override_removed',
            targetType: 'discord_moderation_overrides',
            targetId: deleted.id,
            siteId,
            metadata: {
              discord_user_id: rawDiscordUserId,
              override: deleted.override,
            },
          });
        }

        return res.status(200).json({
          ok: true,
          removed: Boolean(deleted),
          override: deleted ? serializeOverride(deleted) : null,
        });
      }

      // POST manual moderation action
      const parsed = postActionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendApiError(
          res,
          new ApiError({
            code: 'invalid_moderation_payload',
            httpStatus: 400,
            message: parsed.error.issues[0]?.message ?? 'Invalid moderation action payload.',
          }),
        );
      }

      const input = parsed.data;
      const now = new Date();
      const actorEmail =
        typeof req.user?.email === 'string' && req.user.email.trim()
          ? req.user.email.trim()
          : req.apiKey?.name
            ? `api-key:${req.apiKey.name}`
            : null;

      let threadRow: {
        id: number;
        externalSenderId: string | null;
        externalSenderHandle: string | null;
        channelContextJson: Record<string, unknown> | null;
      } | null = null;

      if (input.thread_id != null) {
        const [found] = await db
          .select({
            id: inboxThreads.id,
            externalSenderId: inboxThreads.externalSenderId,
            externalSenderHandle: inboxThreads.externalSenderHandle,
            channelContextJson: inboxThreads.channelContextJson,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.id, input.thread_id),
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'discord'),
            ),
          )
          .limit(1);
        if (!found) {
          return sendApiError(
            res,
            new ApiError({
              code: 'thread_not_found',
              httpStatus: 404,
              message: 'Discord thread not found for this site.',
            }),
          );
        }
        threadRow = {
          id: found.id,
          externalSenderId: found.externalSenderId,
          externalSenderHandle: found.externalSenderHandle,
          channelContextJson: asPlainObject(found.channelContextJson),
        };
      }

      const ctx = threadRow?.channelContextJson ?? null;
      const ctxGuildId = typeof ctx?.guild_id === 'string' ? ctx.guild_id : null;
      const ctxChannelId = typeof ctx?.channel_id === 'string' ? ctx.channel_id : null;
      const ctxParentChannelId =
        typeof ctx?.parent_channel_id === 'string' ? ctx.parent_channel_id : null;
      const ctxThreadId =
        typeof ctx?.thread_id === 'string' && ctx.thread_id.trim() ? ctx.thread_id.trim() : null;
      const ctxIsThread = ctx?.is_thread === true;
      const ctxBotId =
        typeof ctx?.bot_id === 'number' && Number.isSafeInteger(ctx.bot_id) && ctx.bot_id > 0
          ? ctx.bot_id
          : null;

      // Refuse missing/null or conflicting target fields whenever thread_id is supplied.
      if (threadRow) {
        if (input.discord_user_id != null && threadRow.externalSenderId !== input.discord_user_id) {
          return badRequest(res, {
            code: 'conflicting_discord_user_id',
            message: 'discord_user_id does not match the specified thread_id.',
          });
        }
        if (
          input.channel_id != null &&
          input.channel_id !== ctxChannelId &&
          input.channel_id !== ctxParentChannelId
        ) {
          return badRequest(res, {
            code: 'conflicting_channel_id',
            message: 'channel_id does not match the specified thread_id.',
          });
        }
        if (input.action === 'delete_thread' && (!ctxIsThread || !ctxThreadId)) {
          return badRequest(res, {
            code: 'thread_channel_required',
            message: 'The specified inbox thread_id is not a Discord thread.',
          });
        }
        if (input.thread_id_external != null && input.thread_id_external !== ctxThreadId) {
          return badRequest(res, {
            code: 'conflicting_thread_id_external',
            message: 'thread_id_external does not match the specified thread_id.',
          });
        }
        if (input.guild_id != null && ctxGuildId != null && input.guild_id !== ctxGuildId) {
          return badRequest(res, {
            code: 'conflicting_guild_id',
            message: 'guild_id does not match the specified thread_id.',
          });
        }
        if (input.bot_id != null && ctxBotId != null && input.bot_id !== ctxBotId) {
          return badRequest(res, {
            code: 'conflicting_bot_id',
            message: 'bot_id does not match the specified thread_id.',
          });
        }
        if (!threadRow.externalSenderId || !/^\d{1,32}$/.test(threadRow.externalSenderId)) {
          return badRequest(res, {
            code: 'missing_discord_user_id',
            message: 'The specified thread does not have a valid Discord user id.',
          });
        }
      }

      const discordUserId = input.discord_user_id ?? threadRow?.externalSenderId ?? null;
      if (!discordUserId || !/^\d{1,32}$/.test(discordUserId)) {
        return badRequest(res, {
          code: 'missing_discord_user_id',
          message: 'discord_user_id is required (or supply a discord thread_id with a user).',
        });
      }

      const discordUsername =
        input.discord_username ??
        (threadRow?.externalSenderHandle ? threadRow.externalSenderHandle.replace(/^@/, '') : null);
      const channelId = input.channel_id ?? ctxChannelId ?? null;
      const guildIdInput = input.guild_id ?? ctxGuildId ?? null;
      const threadIdExternal = threadRow ? ctxThreadId : (input.thread_id_external ?? null);
      const requestedBotId = input.bot_id ?? ctxBotId ?? null;

      const needsDiscordApi = input.action !== 'trust';
      if (needsDiscordApi && !channelId) {
        return badRequest(res, {
          code: 'missing_channel_id',
          message: 'channel_id is required for Discord moderation actions (or supply thread_id).',
        });
      }
      if (input.action === 'delete_thread' && !threadIdExternal) {
        return badRequest(res, {
          code: 'missing_thread_id_external',
          message:
            'thread_id_external is required for delete_thread (or supply a Discord thread inbox thread_id).',
        });
      }

      // Validate bot ownership against (orgId, siteId) for ALL actions including trust
      // so a caller can never link a cross-tenant bot_id onto an audit row.
      let botRow: typeof discordBots.$inferSelect | null = null;
      let botToken: string | null = null;
      if (needsDiscordApi || requestedBotId != null) {
        const [bot] = requestedBotId
          ? await db
              .select()
              .from(discordBots)
              .where(
                and(
                  eq(discordBots.id, requestedBotId),
                  eq(discordBots.siteId, siteId),
                  eq(discordBots.orgId, orgId),
                ),
              )
              .limit(1)
          : await db
              .select()
              .from(discordBots)
              .where(
                and(
                  eq(discordBots.siteId, siteId),
                  eq(discordBots.orgId, orgId),
                  eq(discordBots.status, 'active'),
                ),
              )
              .orderBy(desc(discordBots.id))
              .limit(1);

        if (!bot) {
          return sendApiError(
            res,
            new ApiError({
              code: 'discord_bot_not_found',
              httpStatus: 404,
              message: 'No matching Discord bot found for this site.',
            }),
          );
        }

        if (needsDiscordApi) {
          if (bot.status !== 'active') {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_bot_not_active',
                httpStatus: 409,
                message: 'Discord bot must be active before running moderation actions.',
              }),
            );
          }
          if (guildIdInput != null && guildIdInput !== bot.guildId) {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_guild_mismatch',
                httpStatus: 403,
                message: 'guild_id does not match this bot guild_id.',
              }),
            );
          }

          botToken = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
          if (!botToken) {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_token_decrypt_failed',
                httpStatus: 500,
                message: 'Stored Discord bot token could not be decrypted.',
              }),
            );
          }

          const configuredIds = configuredBotChannelIds(bot);
          if (configuredIds.size === 0) {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_channel_allowlist_empty',
                httpStatus: 403,
                message: 'Configure allowed Discord channels before running moderation actions.',
              }),
            );
          }
          const verifyChannelId = input.action === 'delete_thread' ? threadIdExternal! : channelId!;
          let channelInfo;
          try {
            channelInfo = await getChannelFn(botToken, verifyChannelId, deps.clientOpts);
          } catch (err) {
            return sendApiError(
              res,
              new ApiError({
                code: 'channel_verification_failed',
                httpStatus: 400,
                message:
                  err instanceof Error
                    ? `Unable to verify target Discord channel/thread: ${err.message}`
                    : 'Unable to verify target Discord channel/thread.',
              }),
            );
          }
          if (!channelInfo.guild_id || channelInfo.guild_id !== bot.guildId) {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_guild_mismatch',
                httpStatus: 403,
                message: 'Target Discord channel does not belong to this bot guild.',
              }),
            );
          }
          if (
            input.action === 'delete_thread' &&
            !DISCORD_THREAD_CHANNEL_TYPES.has(channelInfo.type)
          ) {
            return badRequest(res, {
              code: 'thread_channel_required',
              message: `delete_thread requires a Discord thread channel (type 10, 11, or 12; got ${channelInfo.type}).`,
            });
          }
          const parentAllowed =
            channelInfo.parent_id != null && configuredIds.has(channelInfo.parent_id);
          const selfAllowed = configuredIds.has(channelInfo.id);
          if (!selfAllowed && !parentAllowed) {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_channel_not_allowed',
                httpStatus: 403,
                message: 'Target Discord channel/thread is not in this bot allowed channels.',
              }),
            );
          }
        }
        botRow = bot;
      }

      const resolvedGuildId = guildIdInput ?? botRow?.guildId ?? '';
      const resolvedChannelId = channelId ?? '';
      const reason = input.reason?.trim() || `manual_${input.action}`;
      let status: 'applied' | 'failed' = 'applied';
      let actionReason = reason;
      let deletedMessageIds: string[] = [];
      const warnings: string[] = [];
      let overrideResult: typeof discordModerationOverrides.$inferSelect | null = null;
      let actionType:
        | 'manual_unmute'
        | 'manual_ban'
        | 'manual_delete_timeout'
        | 'manual_delete_thread'
        | 'manual_trust';

      const upsertOverride = async (
        executor: Pick<typeof db, 'insert'>,
        value: 'trusted' | 'blocked',
      ) => {
        const [row] = await executor
          .insert(discordModerationOverrides)
          .values({
            orgId,
            siteId,
            discordUserId,
            discordUsername,
            override: value,
            reason,
            createdByEmail: actorEmail,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [discordModerationOverrides.siteId, discordModerationOverrides.discordUserId],
            set: {
              discordUsername: sql`COALESCE(EXCLUDED.discord_username, ${discordModerationOverrides.discordUsername})`,
              override: value,
              reason,
              createdByEmail: actorEmail,
              updatedAt: now,
            },
            where: eq(discordModerationOverrides.orgId, orgId),
          })
          .returning();
        if (!row) {
          throw new SiteMovedError();
        }
        return row;
      };

      const closeThreadAsSpamAndRejectDrafts = async (executor: Pick<typeof db, 'update'>) => {
        // Follow flush.ts lock order: `discord_inbound_buffers -> inbox_threads`
        // to avoid deadlocks with concurrent buffer flushes.
        if (channelId != null) {
          await executor
            .update(discordInboundBuffers)
            .set({ state: 'done' })
            .where(
              and(
                eq(discordInboundBuffers.siteId, siteId),
                eq(discordInboundBuffers.channelId, channelId),
                eq(discordInboundBuffers.discordUserId, discordUserId),
                eq(discordInboundBuffers.state, 'buffering'),
              ),
            );
        }

        const threadCond = threadRow
          ? and(eq(inboxThreads.id, threadRow.id), eq(inboxThreads.siteId, siteId))
          : and(
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'discord'),
              eq(inboxThreads.externalSenderId, discordUserId),
              ...(channelId != null
                ? [sql`${inboxThreads.channelContextJson}->>'channel_id' = ${channelId}`]
                : []),
              inArray(inboxThreads.status, ['open', 'waiting', 'snoozed']),
            );

        const updatedThreads = await executor
          .update(inboxThreads)
          .set({
            status: 'closed',
            snoozedUntil: null,
            classification: 'spam',
            classificationReason: reason.slice(0, 300),
            unreadForOps: false,
          })
          .where(threadCond)
          .returning({ id: inboxThreads.id });

        const threadIds = updatedThreads.map((t) => t.id);
        if (threadRow && !threadIds.includes(threadRow.id)) threadIds.push(threadRow.id);
        if (threadIds.length > 0) {
          await executor
            .update(inboxDrafts)
            .set({ approvalStatus: 'rejected' })
            .where(
              and(
                eq(inboxDrafts.siteId, siteId),
                inArray(inboxDrafts.threadId, threadIds),
                inArray(inboxDrafts.approvalStatus, ['draft', 'pending_approval']),
              ),
            );
          await executor
            .update(agentJobs)
            .set({
              status: 'canceled',
              leaseToken: null,
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(agentJobs.siteId, siteId),
                inArray(agentJobs.threadId, threadIds),
                inArray(agentJobs.status, ['queued', 'claimed', 'running']),
              ),
            );
        }
      };

      const sendSiteMovedError = () =>
        sendApiError(
          res,
          new ApiError({
            code: 'site_org_changed',
            httpStatus: 409,
            message: 'Site organization changed during the moderation action. Please retry.',
          }),
        );

      let timeoutError: string | null = null;
      if (input.action === 'unmute') {
        actionType = 'manual_unmute';
        if (input.revert_action_id != null) {
          const [targetAction] = await db
            .select({ id: discordModerationActions.id })
            .from(discordModerationActions)
            .where(
              and(
                eq(discordModerationActions.id, input.revert_action_id),
                eq(discordModerationActions.orgId, orgId),
                eq(discordModerationActions.siteId, siteId),
                eq(discordModerationActions.discordUserId, discordUserId),
                eq(discordModerationActions.channelId, resolvedChannelId),
                eq(discordModerationActions.botId, botRow!.id),
                inArray(discordModerationActions.action, [...TIMEOUT_ACTION_TYPES]),
                eq(discordModerationActions.status, 'applied'),
              ),
            )
            .limit(1);
          if (!targetAction) {
            return sendApiError(
              res,
              new ApiError({
                code: 'invalid_revert_action',
                httpStatus: 400,
                message:
                  'revert_action_id must reference an applied timeout/thread-delete action for this site, bot, channel, and user.',
              }),
            );
          }
        }

        try {
          await timeoutFn(
            botToken!,
            botRow!.guildId,
            discordUserId,
            null,
            reason.slice(0, 120),
            deps.clientOpts,
          );
        } catch (err) {
          return sendApiError(
            res,
            new ApiError({
              code: 'discord_unmute_failed',
              httpStatus: 502,
              message: err instanceof Error ? err.message : 'Failed to remove Discord timeout.',
            }),
          );
        }
      } else if (input.action === 'ban') {
        actionType = 'manual_ban';
        try {
          await banFn(
            botToken!,
            botRow!.guildId,
            discordUserId,
            {
              deleteMessageSeconds: input.delete_message_seconds ?? 0,
              reason: reason.slice(0, 120),
            },
            deps.clientOpts,
          );
        } catch (err) {
          return sendApiError(
            res,
            new ApiError({
              code: 'discord_ban_failed',
              httpStatus: 502,
              message: err instanceof Error ? err.message : 'Failed to ban Discord user.',
            }),
          );
        }
      } else if (input.action === 'delete_and_mute') {
        actionType = 'manual_delete_timeout';
        const errors: string[] = [];
        const targetIds =
          input.message_ids && input.message_ids.length > 0
            ? [...new Set(input.message_ids)].slice(0, 100)
            : await collectRecentDiscordUserMessageIds(db, {
                siteId,
                channelId: resolvedChannelId,
                discordUserId,
                since: new Date(now.getTime() - 15 * 60 * 1000),
                limit: 10,
              });

        if (targetIds.length > 0) {
          try {
            const delRes = await bulkDeleteFn(
              botToken!,
              resolvedChannelId,
              targetIds,
              deps.clientOpts,
            );
            deletedMessageIds = delRes.deletedIds;
            if (delRes.failedIds.length > 0) {
              const detail = `failed_ids=${delRes.failedIds.length}`;
              errors.push(`delete:${detail}`);
              warnings.push(`delete_failed:${detail}`);
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message.slice(0, 120) : 'failed';
            errors.push(`delete_batch:${detail}`);
            warnings.push(`delete_failed:${detail}`);
          }
        }

        try {
          await timeoutFn(
            botToken!,
            botRow!.guildId,
            discordUserId,
            new Date(now.getTime() + TIMEOUT_24H_MS),
            reason.slice(0, 120),
            deps.clientOpts,
          );
        } catch (err) {
          timeoutError = err instanceof Error ? err.message : 'Failed to timeout Discord user.';
          errors.push(`timeout:${timeoutError.slice(0, 120)}`);
          status = 'failed';
        }

        if (errors.length > 0) {
          actionReason = `${reason} (${errors.join('; ')})`;
        }
      } else if (input.action === 'delete_thread') {
        actionType = 'manual_delete_thread';
        try {
          await deleteThreadFn(botToken!, threadIdExternal!, reason.slice(0, 120), deps.clientOpts);
          deletedMessageIds = [threadIdExternal!];
        } catch (err) {
          return sendApiError(
            res,
            new ApiError({
              code: 'discord_delete_thread_failed',
              httpStatus: 502,
              message: err instanceof Error ? err.message : 'Failed to delete Discord thread.',
            }),
          );
        }
      } else {
        actionType = 'manual_trust';
      }

      // Single DB transaction following canonical lock order:
      // `sites -> discord_bots -> discord_moderation_*`
      let actionRow: typeof discordModerationActions.$inferSelect | null = null;
      try {
        const txOut = await db.transaction(async (tx) => {
          await lockSiteForOrg(tx, siteId, orgId);
          if (botRow != null) {
            await lockBotForOrg(tx, botRow.id, siteId, orgId);
          }
          let ov: typeof discordModerationOverrides.$inferSelect | null = null;

          if (input.action === 'unmute') {
            if (input.revert_action_id != null) {
              await tx
                .update(discordModerationActions)
                .set({
                  status: 'reverted',
                  revertedAt: now,
                  revertedByEmail: actorEmail,
                })
                .where(
                  and(
                    eq(discordModerationActions.id, input.revert_action_id),
                    eq(discordModerationActions.orgId, orgId),
                    eq(discordModerationActions.siteId, siteId),
                    eq(discordModerationActions.discordUserId, discordUserId),
                    eq(discordModerationActions.channelId, resolvedChannelId),
                    eq(discordModerationActions.botId, botRow!.id),
                    inArray(discordModerationActions.action, [...TIMEOUT_ACTION_TYPES]),
                    eq(discordModerationActions.status, 'applied'),
                  ),
                );
            }
          } else if (input.action === 'ban') {
            ov = await upsertOverride(tx, 'blocked');
            await closeThreadAsSpamAndRejectDrafts(tx);
          } else if (input.action === 'delete_and_mute') {
            // Do NOT write a permanent 'blocked' override for a temporary 24h timeout.
            if (status === 'applied') {
              await closeThreadAsSpamAndRejectDrafts(tx);
            }
          } else if (input.action === 'delete_thread') {
            await closeThreadAsSpamAndRejectDrafts(tx);
          } else {
            ov = await upsertOverride(tx, 'trusted');
          }

          const [act] = await tx
            .insert(discordModerationActions)
            .values({
              orgId,
              siteId,
              botId: botRow?.id ?? null,
              guildId: resolvedGuildId,
              channelId: resolvedChannelId,
              threadIdExternal: threadIdExternal ?? null,
              discordUserId,
              discordUsername,
              inboxThreadId: threadRow?.id ?? null,
              kind: 'manual_action',
              action: actionType,
              status,
              deletedMessageIdsJson: deletedMessageIds,
              reason: actionReason,
              actorEmail,
              createdAt: now,
            })
            .returning();

          return { ov, act: act ?? null };
        });

        overrideResult = txOut.ov;
        actionRow = txOut.act;
      } catch (err) {
        if (err instanceof SiteMovedError) {
          return sendSiteMovedError();
        }
        if (err instanceof BotRemovedError) {
          return sendApiError(
            res,
            new ApiError({
              code: 'discord_bot_not_found',
              httpStatus: 404,
              message: 'Discord bot was removed during the moderation action. Please retry.',
            }),
          );
        }
        throw err;
      }

      await auditFn({
        user: req.user,
        req,
        siteId,
        action: `discord.moderation.${input.action}`,
        targetType: 'discord_moderation',
        targetId: actionRow?.id ?? discordUserId,
        metadata: {
          discordUserId,
          guildId: resolvedGuildId,
          channelId: resolvedChannelId,
          threadIdExternal: threadIdExternal ?? null,
          threadId: threadRow?.id ?? null,
          deletedMessageIds,
          ...(status === 'failed' ? { status } : {}),
          reason: actionReason,
        },
      });

      if (input.action === 'delete_and_mute' && status === 'failed') {
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_timeout_failed',
            httpStatus: 502,
            message: timeoutError ?? 'Failed to timeout Discord user.',
            detail: {
              action_id: actionRow?.id ?? null,
              deleted_message_ids: deletedMessageIds,
            },
          }),
        );
      }

      await emitFn(
        siteId,
        'inbox.discord.moderation',
        {
          actionId: actionRow?.id ?? null,
          kind: 'manual_action',
          action: actionType,
          status,
          guildId: resolvedGuildId,
          channelId: resolvedChannelId,
          threadIdExternal: threadIdExternal ?? null,
          discordUserId,
          discordUsername,
          threadId: threadRow?.id ?? null,
          deletedMessageIds,
          reason: actionReason,
          actorEmail,
        },
        db,
      ).catch(() => null);

      return res.status(200).json({
        ok: true,
        action: actionRow ? serializeAction(actionRow) : null,
        override: overrideResult ? serializeOverride(overrideResult) : null,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord moderation actions',
      logContext: (req) => ({
        site: req.query.id,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDiscordModerationActionsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', POST: 'write', DELETE: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/moderation/actions')({
  server: { handlers: allMethods(routeHandler) },
});
