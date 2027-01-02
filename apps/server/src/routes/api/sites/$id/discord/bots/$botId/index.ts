import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { discordBots } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { encryptSlot } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  parseSnowflakeArrayInput,
  parseSnowflakeId,
  parseStringArrayInput,
  serializeDiscordBot,
} from '@/lib/discord/bots';
import {
  DiscordApiError,
  getCurrentBotUser,
  type DiscordClientOptions,
} from '@/lib/discord/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createDiscordBotItemHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
    clientOpts?: DiscordClientOptions;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    requireAdmin?: typeof requireCurrentOrgAdminActor;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const requireAdmin = deps.requireAdmin ?? requireCurrentOrgAdminActor;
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
      const siteId = Number(req.query.id);
      const botId = Number(req.query.botId);
      if (
        !Number.isSafeInteger(siteId) ||
        siteId <= 0 ||
        !Number.isSafeInteger(botId) ||
        botId <= 0
      ) {
        return sendApiError(
          res,
          new ApiError({
            code: 'invalid_ids',
            httpStatus: 400,
            message: 'Invalid site or bot id.',
          }),
        );
      }

      const orgId = await verifySite(req, res, siteId);
      if (!orgId) return;

      const [existing] = await db
        .select()
        .from(discordBots)
        .where(
          and(
            eq(discordBots.id, botId),
            eq(discordBots.siteId, siteId),
            eq(discordBots.orgId, orgId),
          ),
        )
        .limit(1);

      if (!existing) {
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_bot_not_found',
            httpStatus: 404,
            message: 'Discord bot not found.',
          }),
        );
      }

      if (req.method === 'GET') {
        return res.status(200).json({ bot: serializeDiscordBot(existing) });
      }

      if (req.method === 'PATCH' || req.method === 'DELETE') {
        if (!(await requireAdmin(req))) {
          return workspaceAdminRequired(res);
        }
      }

      if (req.method === 'PATCH') {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const updates: Partial<typeof discordBots.$inferInsert> = {
          updatedAt: new Date(),
        };

        try {
          if (body.guild_id !== undefined) {
            updates.guildId = parseSnowflakeId(body.guild_id, 'guild_id');
          }
          if (body.ticket_category_ids !== undefined) {
            updates.ticketCategoryIdsJson = parseSnowflakeArrayInput(
              body.ticket_category_ids,
              'ticket_category_ids',
            );
          }
          if (body.forum_channel_ids !== undefined) {
            updates.forumChannelIdsJson = parseSnowflakeArrayInput(
              body.forum_channel_ids,
              'forum_channel_ids',
            );
          }
          if (body.public_channel_ids !== undefined) {
            updates.publicChannelIdsJson = parseSnowflakeArrayInput(
              body.public_channel_ids,
              'public_channel_ids',
            );
          }
          if (body.guard_only_channel_ids !== undefined) {
            updates.guardOnlyChannelIdsJson = parseSnowflakeArrayInput(
              body.guard_only_channel_ids,
              'guard_only_channel_ids',
            );
          }
          if (body.ticket_panel_channel_id !== undefined) {
            updates.ticketPanelChannelId =
              body.ticket_panel_channel_id === null
                ? null
                : parseSnowflakeId(body.ticket_panel_channel_id, 'ticket_panel_channel_id');
          }
          if (body.staff_role_ids !== undefined) {
            updates.staffRoleIdsJson = parseSnowflakeArrayInput(
              body.staff_role_ids,
              'staff_role_ids',
            );
          }
          if (body.trusted_role_ids !== undefined) {
            updates.trustedRoleIdsJson = parseSnowflakeArrayInput(
              body.trusted_role_ids,
              'trusted_role_ids',
            );
          }
          if (body.admin_discord_user_ids !== undefined) {
            updates.adminDiscordUserIdsJson = parseSnowflakeArrayInput(
              body.admin_discord_user_ids,
              'admin_discord_user_ids',
            );
          }
          if (body.forbidden_terms !== undefined) {
            updates.forbiddenTermsJson = parseStringArrayInput(
              body.forbidden_terms,
              'forbidden_terms',
            );
          }
        } catch (err) {
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_bot_settings',
              httpStatus: 422,
              message: (err as Error).message,
            }),
          );
        }

        if (body.auto_thread_on_reply !== undefined) {
          updates.autoThreadOnReply = Boolean(body.auto_thread_on_reply);
        }

        const nextDebounce =
          body.debounce_secs !== undefined ? Number(body.debounce_secs) : existing.debounceSecs;
        const nextMaxHold =
          body.max_hold_secs !== undefined ? Number(body.max_hold_secs) : existing.maxHoldSecs;
        if (
          !Number.isInteger(nextDebounce) ||
          nextDebounce < 5 ||
          nextDebounce > 300 ||
          !Number.isInteger(nextMaxHold) ||
          nextMaxHold < nextDebounce ||
          nextMaxHold > 600
        ) {
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_timing_window',
              httpStatus: 422,
              message:
                'debounce_secs (5..300) and max_hold_secs (debounce_secs..600) must be valid integers.',
            }),
          );
        }
        if (body.debounce_secs !== undefined) updates.debounceSecs = nextDebounce;
        if (body.max_hold_secs !== undefined) updates.maxHoldSecs = nextMaxHold;

        if (body.bot_token !== undefined) {
          const nextToken = typeof body.bot_token === 'string' ? body.bot_token.trim() : '';
          if (!nextToken) {
            return sendApiError(
              res,
              new ApiError({
                code: 'bot_token_required',
                httpStatus: 422,
                message: 'bot_token cannot be empty.',
              }),
            );
          }
          let me;
          try {
            me = await getCurrentBotUser(nextToken, deps.clientOpts);
          } catch (err) {
            const msg =
              err instanceof DiscordApiError ? err.description : 'Failed to verify bot token.';
            return sendApiError(
              res,
              new ApiError({
                code: 'invalid_bot_token',
                httpStatus: 422,
                message: msg,
              }),
            );
          }
          if (me.id !== existing.botUid) {
            return sendApiError(
              res,
              new ApiError({
                code: 'discord_bot_uid_mismatch',
                httpStatus: 409,
                message: 'The new bot token belongs to a different Discord bot user ID.',
              }),
            );
          }
          const encrypted = encryptSlot(nextToken);
          if (!encrypted.ciphertext || !encrypted.ciphertextKeyId) {
            return sendApiError(
              res,
              new ApiError({
                code: 'bot_token_encryption_failed',
                httpStatus: 500,
                message: 'Could not encrypt Discord bot token.',
              }),
            );
          }
          updates.encryptedBotToken = encrypted.ciphertext;
          updates.ciphertextKeyId = encrypted.ciphertextKeyId;
          updates.botUsername = me.username;
        }

        const [updated] = await db
          .update(discordBots)
          .set(updates)
          .where(
            and(
              eq(discordBots.id, botId),
              eq(discordBots.siteId, siteId),
              eq(discordBots.orgId, orgId),
            ),
          )
          .returning();

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'discord.bot.update',
          targetType: 'discord_bot',
          targetId: botId,
          metadata: { botUid: existing.botUid, guildId: updated.guildId },
        });

        return res.status(200).json({ bot: serializeDiscordBot(updated) });
      }

      if (req.method === 'DELETE') {
        await db
          .delete(discordBots)
          .where(
            and(
              eq(discordBots.id, botId),
              eq(discordBots.siteId, siteId),
              eq(discordBots.orgId, orgId),
            ),
          );

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'discord.bot.delete',
          targetType: 'discord_bot',
          targetId: botId,
          metadata: { botUid: existing.botUid },
        });

        return res.status(200).json({ ok: true });
      }

      res.setHeader('Allow', 'GET, PATCH, DELETE');
      return sendApiError(
        res,
        new ApiError({
          code: 'method_not_allowed',
          httpStatus: 405,
          message: 'Method not allowed. Supported: GET, PATCH, DELETE.',
          detail: { allow: ['GET', 'PATCH', 'DELETE'] },
        }),
      );
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord bot item',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDiscordBotItemHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', PATCH: 'write', DELETE: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/bots/$botId/')({
  server: { handlers: allMethods(routeHandler) },
});
