import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentJobs,
  inboxDrafts,
  inboxThreads,
  sites,
  telegramBots,
  telegramInboundBuffers,
  telegramModerationActions,
  telegramModerationOverrides,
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
import { emitSiteEvent } from '@/lib/events/emit';
import {
  banChatMember,
  deleteMessage,
  deleteMessages,
  getChat,
  restrictChatMember,
  type TelegramClientOptions,
} from '@/lib/telegram/client';
import {
  collectRecentUserMessageIds,
  MUTE_24H_SECONDS,
  MUTED_PERMISSIONS,
  UNMUTED_PERMISSIONS,
} from '@/lib/telegram/moderation';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const postActionSchema = z.object({
  action: z.enum(['unmute', 'ban', 'delete_and_mute', 'trust']),
  tg_user_id: z.number().int().positive().safe().optional(),
  tg_username: z.string().trim().max(128).optional().nullable(),
  bot_id: z.number().int().positive().safe().optional(),
  chat_id: z
    .number()
    .int()
    .safe()
    .refine((v) => v !== 0, 'chat_id must be non-zero')
    .optional(),
  thread_id: z.number().int().positive().safe().optional(),
  message_ids: z.array(z.number().int().positive().safe()).max(100).optional(),
  reason: z.string().trim().max(500).optional().nullable(),
  revoke_messages: z.boolean().optional(),
  revert_action_id: z.number().int().positive().safe().optional(),
});

function serializeAction(row: typeof telegramModerationActions.$inferSelect) {
  return {
    id: row.id,
    org_id: row.orgId,
    site_id: row.siteId,
    bot_id: row.botId,
    chat_id: row.chatId,
    tg_user_id: row.tgUserId,
    tg_username: row.tgUsername,
    thread_id: row.threadId,
    kind: row.kind,
    action: row.action,
    status: row.status,
    deleted_message_ids: Array.isArray(row.deletedMessageIdsJson) ? row.deletedMessageIdsJson : [],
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

function serializeOverride(row: typeof telegramModerationOverrides.$inferSelect) {
  return {
    id: row.id,
    org_id: row.orgId,
    site_id: row.siteId,
    tg_user_id: row.tgUserId,
    tg_username: row.tgUsername,
    override: row.override,
    reason: row.reason,
    created_by_email: row.createdByEmail,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function asChatIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const item of raw) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isSafeInteger(n) && n !== 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

const RESTRICT_ACTION_TYPES = ['delete_and_restrict_24h', 'manual_delete_mute'] as const;

class SiteMovedError extends Error {
  constructor() {
    super('site_org_changed');
  }
}

class BotRemovedError extends Error {
  constructor() {
    super('telegram_bot_not_found');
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
    .select({ id: telegramBots.id })
    .from(telegramBots)
    .where(
      and(
        eq(telegramBots.id, botId),
        eq(telegramBots.siteId, siteId),
        eq(telegramBots.orgId, orgId),
      ),
    )
    .for('key share')
    .limit(1);
  if (!locked) {
    throw new BotRemovedError();
  }
}

export function createTelegramModerationActionsHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    restrictChatMemberFn?: typeof restrictChatMember;
    banChatMemberFn?: typeof banChatMember;
    deleteMessageFn?: typeof deleteMessage;
    deleteMessagesFn?: typeof deleteMessages;
    getChatFn?: typeof getChat;
    emitEventFn?: typeof emitSiteEvent;
    clientOpts?: TelegramClientOptions;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const decryptFn = deps.decryptTokenFn ?? decrypt;
  const restrictFn = deps.restrictChatMemberFn ?? restrictChatMember;
  const banFn = deps.banChatMemberFn ?? banChatMember;
  const deleteFn = deps.deleteMessageFn ?? deleteMessage;
  const deleteBatchFn = deps.deleteMessagesFn ?? deleteMessages;
  const getChatFn = deps.getChatFn ?? getChat;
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
        const rawTgUserId = req.query.tg_user_id;
        const rawKind = typeof req.query.kind === 'string' ? req.query.kind.trim() : '';
        const rawLimit = Number(req.query.limit ?? 50);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
          : 50;

        const actionPreds = [
          eq(telegramModerationActions.orgId, orgId),
          eq(telegramModerationActions.siteId, siteId),
        ];
        const overridePreds = [
          eq(telegramModerationOverrides.orgId, orgId),
          eq(telegramModerationOverrides.siteId, siteId),
        ];

        if (rawThreadId !== undefined && rawThreadId !== '') {
          const threadId = Number(rawThreadId);
          if (!Number.isSafeInteger(threadId) || threadId <= 0) {
            return badRequest(res, { code: 'invalid_thread_id', message: 'Invalid thread_id.' });
          }
          actionPreds.push(eq(telegramModerationActions.threadId, threadId));
        }

        if (rawTgUserId !== undefined && rawTgUserId !== '') {
          const tgUserId = Number(rawTgUserId);
          if (!Number.isSafeInteger(tgUserId) || tgUserId <= 0) {
            return badRequest(res, { code: 'invalid_tg_user_id', message: 'Invalid tg_user_id.' });
          }
          actionPreds.push(eq(telegramModerationActions.tgUserId, tgUserId));
          overridePreds.push(eq(telegramModerationOverrides.tgUserId, tgUserId));
        }

        if (
          rawKind === 'pii_redaction' ||
          rawKind === 'competitor_spam' ||
          rawKind === 'manual_action'
        ) {
          actionPreds.push(eq(telegramModerationActions.kind, rawKind));
        }

        const [actionRows, overrideRows] = await Promise.all([
          db
            .select()
            .from(telegramModerationActions)
            .where(and(...actionPreds))
            .orderBy(desc(telegramModerationActions.createdAt), desc(telegramModerationActions.id))
            .limit(limit),
          db
            .select()
            .from(telegramModerationOverrides)
            .where(and(...overridePreds))
            .orderBy(desc(telegramModerationOverrides.updatedAt))
            .limit(limit),
        ]);

        return res.status(200).json({
          actions: actionRows.map(serializeAction),
          overrides: overrideRows.map(serializeOverride),
        });
      }

      if (req.method === 'DELETE') {
        const rawVal = req.query.tg_user_id ?? req.body?.tg_user_id;
        const rawStr =
          typeof rawVal === 'number'
            ? String(rawVal)
            : typeof rawVal === 'string'
              ? rawVal.trim()
              : '';
        const tgUserId = /^\d+$/.test(rawStr) ? Number(rawStr) : NaN;
        if (!Number.isSafeInteger(tgUserId) || tgUserId <= 0) {
          return badRequest(res, { code: 'invalid_tg_user_id', message: 'Invalid tg_user_id.' });
        }

        const [deleted] = await db
          .delete(telegramModerationOverrides)
          .where(
            and(
              eq(telegramModerationOverrides.orgId, orgId),
              eq(telegramModerationOverrides.siteId, siteId),
              eq(telegramModerationOverrides.tgUserId, tgUserId),
            ),
          )
          .returning();

        if (deleted) {
          void auditFn({
            req,
            action: 'telegram.moderation.override_removed',
            targetType: 'telegram_moderation_overrides',
            targetId: deleted.id,
            siteId,
            metadata: {
              tg_user_id: tgUserId,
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
        tgBotId: number | null;
        tgChatId: number | null;
        tgUserId: number | null;
        tgUsername: string | null;
      } | null = null;

      if (input.thread_id != null) {
        const [found] = await db
          .select({
            id: inboxThreads.id,
            tgBotId: inboxThreads.tgBotId,
            tgChatId: inboxThreads.tgChatId,
            tgUserId: inboxThreads.tgUserId,
            tgUsername: inboxThreads.tgUsername,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.id, input.thread_id),
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'telegram'),
            ),
          )
          .limit(1);
        if (!found) {
          return sendApiError(
            res,
            new ApiError({
              code: 'thread_not_found',
              httpStatus: 404,
              message: 'Telegram thread not found for this site.',
            }),
          );
        }
        threadRow = found;
      }

      // Refuse missing/null or conflicting target fields whenever thread_id is supplied.
      // Never allow an unrelated tg_user_id/chat_id/bot_id to mutate an external channel thread.
      if (threadRow) {
        if (input.tg_user_id != null && threadRow.tgUserId !== input.tg_user_id) {
          return badRequest(res, {
            code: 'conflicting_tg_user_id',
            message: 'tg_user_id does not match the specified thread_id.',
          });
        }
        if (input.chat_id != null && threadRow.tgChatId !== input.chat_id) {
          return badRequest(res, {
            code: 'conflicting_chat_id',
            message: 'chat_id does not match the specified thread_id.',
          });
        }
        if (input.bot_id != null && threadRow.tgBotId !== input.bot_id) {
          return badRequest(res, {
            code: 'conflicting_bot_id',
            message: 'bot_id does not match the specified thread_id.',
          });
        }
        if (threadRow.tgUserId == null || threadRow.tgUserId <= 0) {
          return badRequest(res, {
            code: 'missing_tg_user_id',
            message: 'The specified thread does not have an individual Telegram user id.',
          });
        }
      }

      const tgUserId = input.tg_user_id ?? threadRow?.tgUserId ?? null;
      if (tgUserId == null || !Number.isSafeInteger(tgUserId) || tgUserId <= 0) {
        return badRequest(res, {
          code: 'missing_tg_user_id',
          message: 'tg_user_id is required (or supply a telegram thread_id with a user).',
        });
      }

      const tgUsername = input.tg_username ?? threadRow?.tgUsername ?? null;
      const chatId = input.chat_id ?? threadRow?.tgChatId ?? null;
      const requestedBotId = input.bot_id ?? threadRow?.tgBotId ?? null;

      const needsTelegramApi = input.action !== 'trust';
      if (needsTelegramApi) {
        if (chatId == null || chatId === 0) {
          return badRequest(res, {
            code: 'missing_chat_id',
            message: 'chat_id is required for Telegram moderation actions (or supply thread_id).',
          });
        }
        if (chatId > 0) {
          return badRequest(res, {
            code: 'group_chat_required',
            message: 'Telegram moderation actions require a group or supergroup chat_id (< 0).',
          });
        }
      }

      // Validate bot ownership against (orgId, siteId) for ALL actions including trust
      // so a caller can never link a cross-tenant bot_id onto an audit row.
      let botRow: typeof telegramBots.$inferSelect | null = null;
      let botToken: string | null = null;
      if (needsTelegramApi || requestedBotId != null) {
        const [bot] = requestedBotId
          ? await db
              .select()
              .from(telegramBots)
              .where(
                and(
                  eq(telegramBots.id, requestedBotId),
                  eq(telegramBots.siteId, siteId),
                  eq(telegramBots.orgId, orgId),
                ),
              )
              .limit(1)
          : await db
              .select()
              .from(telegramBots)
              .where(
                and(
                  eq(telegramBots.siteId, siteId),
                  eq(telegramBots.orgId, orgId),
                  eq(telegramBots.status, 'active'),
                ),
              )
              .orderBy(desc(telegramBots.id))
              .limit(1);

        if (!bot) {
          return sendApiError(
            res,
            new ApiError({
              code: 'telegram_bot_not_found',
              httpStatus: 404,
              message: 'No matching Telegram bot found for this site.',
            }),
          );
        }

        if (needsTelegramApi) {
          if (bot.status !== 'active') {
            return sendApiError(
              res,
              new ApiError({
                code: 'telegram_bot_not_active',
                httpStatus: 409,
                message: 'Telegram bot must be active before running moderation actions.',
              }),
            );
          }
          const allowedChats = asChatIdList(bot.allowedChatIdsJson);
          if (allowedChats.length > 0 && !allowedChats.includes(chatId!)) {
            return sendApiError(
              res,
              new ApiError({
                code: 'telegram_chat_not_allowed',
                httpStatus: 403,
                message: 'chat_id is not in this bot allowed_chat_ids.',
              }),
            );
          }
          botToken = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
          if (!botToken) {
            return sendApiError(
              res,
              new ApiError({
                code: 'telegram_token_decrypt_failed',
                httpStatus: 500,
                message: 'Stored Telegram bot token could not be decrypted.',
              }),
            );
          }
          // Distinguish Telegram group/supergroup from channel (both have negative chat IDs).
          let verifiedChatType: string | null = null;
          try {
            const chatInfo = await getChatFn(botToken, { chatId: chatId! }, deps.clientOpts);
            verifiedChatType = chatInfo.type;
          } catch (err) {
            return sendApiError(
              res,
              new ApiError({
                code: 'group_chat_verification_failed',
                httpStatus: 400,
                message:
                  err instanceof Error
                    ? `Unable to verify target Telegram chat is a group/supergroup: ${err.message}`
                    : 'Unable to verify target Telegram chat is a group/supergroup.',
              }),
            );
          }
          if (verifiedChatType !== 'group' && verifiedChatType !== 'supergroup') {
            return badRequest(res, {
              code: 'group_chat_required',
              message: `Telegram moderation actions require a group or supergroup (got ${verifiedChatType}).`,
            });
          }
        }
        botRow = bot;
      }

      const reason = input.reason?.trim() || `manual_${input.action}`;
      let status: 'applied' | 'failed' = 'applied';
      let actionReason = reason;
      let deletedMessageIds: number[] = [];
      const warnings: string[] = [];
      let overrideResult: typeof telegramModerationOverrides.$inferSelect | null = null;
      let actionType: 'manual_unmute' | 'manual_ban' | 'manual_delete_mute' | 'manual_trust';

      const upsertOverride = async (
        executor: Pick<typeof db, 'insert'>,
        value: 'trusted' | 'blocked',
      ) => {
        const [row] = await executor
          .insert(telegramModerationOverrides)
          .values({
            orgId,
            siteId,
            tgUserId,
            tgUsername,
            override: value,
            reason,
            createdByEmail: actorEmail,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [telegramModerationOverrides.siteId, telegramModerationOverrides.tgUserId],
            set: {
              tgUsername: sql`COALESCE(EXCLUDED.tg_username, ${telegramModerationOverrides.tgUsername})`,
              override: value,
              reason,
              createdByEmail: actorEmail,
              updatedAt: now,
            },
            where: eq(telegramModerationOverrides.orgId, orgId),
          })
          .returning();
        if (!row) {
          throw new SiteMovedError();
        }
        return row;
      };

      const closeThreadAsSpamAndRejectDrafts = async (executor: Pick<typeof db, 'update'>) => {
        // Follow flush.ts lock order: `telegram_inbound_buffers -> inbox_threads`
        // to avoid deadlocks with concurrent buffer flushes.
        if (chatId != null) {
          await executor
            .update(telegramInboundBuffers)
            .set({ state: 'done' })
            .where(
              and(
                eq(telegramInboundBuffers.siteId, siteId),
                eq(telegramInboundBuffers.chatId, chatId),
                eq(telegramInboundBuffers.tgUserId, tgUserId),
                eq(telegramInboundBuffers.state, 'buffering'),
              ),
            );
        }

        const threadCond = threadRow
          ? and(eq(inboxThreads.id, threadRow.id), eq(inboxThreads.siteId, siteId))
          : and(
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'telegram'),
              eq(inboxThreads.tgUserId, tgUserId),
              ...(chatId != null ? [eq(inboxThreads.tgChatId, chatId)] : []),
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

      let restrictError: string | null = null;
      if (input.action === 'unmute') {
        actionType = 'manual_unmute';
        if (input.revert_action_id != null) {
          const [targetAction] = await db
            .select({ id: telegramModerationActions.id })
            .from(telegramModerationActions)
            .where(
              and(
                eq(telegramModerationActions.id, input.revert_action_id),
                eq(telegramModerationActions.orgId, orgId),
                eq(telegramModerationActions.siteId, siteId),
                eq(telegramModerationActions.tgUserId, tgUserId),
                eq(telegramModerationActions.chatId, chatId!),
                eq(telegramModerationActions.botId, botRow!.id),
                inArray(telegramModerationActions.action, [...RESTRICT_ACTION_TYPES]),
                eq(telegramModerationActions.status, 'applied'),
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
                  'revert_action_id must reference an applied restrict action for this site, bot, chat, and user.',
              }),
            );
          }
        }

        try {
          await restrictFn(
            botToken!,
            {
              chatId: chatId!,
              userId: tgUserId,
              permissions: UNMUTED_PERMISSIONS,
              untilDate: 0,
            },
            deps.clientOpts,
          );
        } catch (err) {
          return sendApiError(
            res,
            new ApiError({
              code: 'telegram_unmute_failed',
              httpStatus: 502,
              message: err instanceof Error ? err.message : 'Failed to unmute Telegram user.',
            }),
          );
        }
      } else if (input.action === 'ban') {
        actionType = 'manual_ban';
        try {
          await banFn(
            botToken!,
            {
              chatId: chatId!,
              userId: tgUserId,
              revokeMessages: input.revoke_messages === true,
            },
            deps.clientOpts,
          );
        } catch (err) {
          return sendApiError(
            res,
            new ApiError({
              code: 'telegram_ban_failed',
              httpStatus: 502,
              message: err instanceof Error ? err.message : 'Failed to ban Telegram user.',
            }),
          );
        }
      } else if (input.action === 'delete_and_mute') {
        actionType = 'manual_delete_mute';
        const errors: string[] = [];
        const targetIds =
          input.message_ids && input.message_ids.length > 0
            ? [...new Set(input.message_ids)].slice(0, 100)
            : await collectRecentUserMessageIds(db, {
                siteId,
                chatId: chatId!,
                tgUserId,
                since: new Date(now.getTime() - 15 * 60 * 1000),
                limit: 10,
              });

        if (targetIds.length === 1) {
          try {
            await deleteFn(
              botToken!,
              { chatId: chatId!, messageId: targetIds[0]! },
              deps.clientOpts,
            );
            deletedMessageIds = [targetIds[0]!];
          } catch (err) {
            const detail = err instanceof Error ? err.message.slice(0, 120) : 'failed';
            errors.push(`delete:${detail}`);
            warnings.push(`delete_failed:${detail}`);
          }
        } else if (targetIds.length > 1) {
          try {
            await deleteBatchFn(
              botToken!,
              { chatId: chatId!, messageIds: targetIds },
              deps.clientOpts,
            );
            deletedMessageIds = targetIds;
          } catch (err) {
            const detail = err instanceof Error ? err.message.slice(0, 120) : 'failed';
            errors.push(`delete_batch:${detail}`);
            warnings.push(`delete_failed:${detail}`);
          }
        }

        try {
          await restrictFn(
            botToken!,
            {
              chatId: chatId!,
              userId: tgUserId,
              permissions: MUTED_PERMISSIONS,
              untilDate: Math.floor(now.getTime() / 1000) + MUTE_24H_SECONDS,
            },
            deps.clientOpts,
          );
        } catch (err) {
          restrictError = err instanceof Error ? err.message : 'Failed to mute Telegram user.';
          errors.push(`restrict:${restrictError.slice(0, 120)}`);
          status = 'failed';
        }

        if (errors.length > 0) {
          actionReason = `${reason} (${errors.join('; ')})`;
        }
      } else {
        actionType = 'manual_trust';
      }

      // Single DB transaction for all post-Telegram mutations, strictly following
      // canonical lock order: `sites -> telegram_bots -> telegram_moderation_*`
      // so concurrent site moves or bot deletes never deadlock or write stale refs.
      let actionRow: typeof telegramModerationActions.$inferSelect | null = null;
      try {
        const txOut = await db.transaction(async (tx) => {
          await lockSiteForOrg(tx, siteId, orgId);
          if (botRow != null) {
            await lockBotForOrg(tx, botRow.id, siteId, orgId);
          }
          let ov: typeof telegramModerationOverrides.$inferSelect | null = null;

          if (input.action === 'unmute') {
            if (input.revert_action_id != null) {
              await tx
                .update(telegramModerationActions)
                .set({
                  status: 'reverted',
                  revertedAt: now,
                  revertedByEmail: actorEmail,
                })
                .where(
                  and(
                    eq(telegramModerationActions.id, input.revert_action_id),
                    eq(telegramModerationActions.orgId, orgId),
                    eq(telegramModerationActions.siteId, siteId),
                    eq(telegramModerationActions.tgUserId, tgUserId),
                    eq(telegramModerationActions.chatId, chatId!),
                    eq(telegramModerationActions.botId, botRow!.id),
                    inArray(telegramModerationActions.action, [...RESTRICT_ACTION_TYPES]),
                    eq(telegramModerationActions.status, 'applied'),
                  ),
                );
            }
          } else if (input.action === 'ban') {
            ov = await upsertOverride(tx, 'blocked');
            await closeThreadAsSpamAndRejectDrafts(tx);
          } else if (input.action === 'delete_and_mute') {
            // Do NOT write a permanent 'blocked' override for a temporary 24h mute.
            if (status === 'applied') {
              await closeThreadAsSpamAndRejectDrafts(tx);
            }
          } else {
            ov = await upsertOverride(tx, 'trusted');
          }

          const [act] = await tx
            .insert(telegramModerationActions)
            .values({
              orgId,
              siteId,
              botId: botRow?.id ?? null,
              chatId: chatId ?? 0,
              tgUserId,
              tgUsername,
              threadId: threadRow?.id ?? null,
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
              code: 'telegram_bot_not_found',
              httpStatus: 404,
              message: 'Telegram bot was removed during the moderation action. Please retry.',
            }),
          );
        }
        throw err;
      }

      await auditFn({
        user: req.user,
        req,
        siteId,
        action: `telegram.moderation.${input.action}`,
        targetType: 'telegram_moderation',
        targetId: actionRow?.id ?? tgUserId,
        metadata: {
          tgUserId,
          chatId,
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
            code: 'telegram_mute_failed',
            httpStatus: 502,
            message: restrictError ?? 'Failed to mute Telegram user.',
            detail: {
              action_id: actionRow?.id ?? null,
              deleted_message_ids: deletedMessageIds,
            },
          }),
        );
      }

      await emitFn(
        siteId,
        'inbox.telegram.moderation',
        {
          actionId: actionRow?.id ?? null,
          kind: 'manual_action',
          action: actionType,
          status,
          chatId: chatId ?? 0,
          tgUserId,
          tgUsername,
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
      logLabel: 'telegram moderation actions',
      logContext: (req) => ({
        site: req.query.id,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createTelegramModerationActionsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', POST: 'write', DELETE: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/telegram/moderation/actions')({
  server: { handlers: allMethods(routeHandler) },
});
