import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, desc, eq } from 'drizzle-orm';
import { discordBots, sites } from '@/db/schema';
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

export function createDiscordBotsHandler(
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
      if (!Number.isSafeInteger(siteId) || siteId <= 0) {
        return sendApiError(
          res,
          new ApiError({ code: 'invalid_site_id', httpStatus: 400, message: 'Invalid site id.' }),
        );
      }

      const orgId = await verifySite(req, res, siteId);
      if (!orgId) return;

      const [site] = await db
        .select({ id: sites.id, orgId: sites.orgId })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
      if (!site || !site.orgId) {
        return sendApiError(
          res,
          new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
        );
      }

      if (req.method === 'GET') {
        const rows = await db
          .select()
          .from(discordBots)
          .where(and(eq(discordBots.siteId, siteId), eq(discordBots.orgId, orgId)))
          .orderBy(desc(discordBots.id));
        return res.status(200).json({ bots: rows.map(serializeDiscordBot) });
      }

      if (req.method === 'POST') {
        if (!(await requireAdmin(req))) {
          return workspaceAdminRequired(res);
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const botToken = typeof body.bot_token === 'string' ? body.bot_token.trim() : '';
        if (!botToken) {
          return sendApiError(
            res,
            new ApiError({
              code: 'bot_token_required',
              httpStatus: 422,
              message: 'bot_token is required.',
            }),
          );
        }

        let guildId: string;
        let ticketCategoryIds: string[] = [];
        let forumChannelIds: string[] = [];
        let publicChannelIds: string[] = [];
        let guardOnlyChannelIds: string[] = [];
        let ticketPanelChannelId: string | null = null;
        let staffRoleIds: string[] = [];
        let trustedRoleIds: string[] = [];
        let adminDiscordUserIds: string[] = [];
        let forbiddenTerms: string[] = [];
        try {
          guildId = parseSnowflakeId(body.guild_id, 'guild_id');
          if (body.ticket_category_ids !== undefined) {
            ticketCategoryIds = parseSnowflakeArrayInput(
              body.ticket_category_ids,
              'ticket_category_ids',
            );
          }
          if (body.forum_channel_ids !== undefined) {
            forumChannelIds = parseSnowflakeArrayInput(body.forum_channel_ids, 'forum_channel_ids');
          }
          if (body.public_channel_ids !== undefined) {
            publicChannelIds = parseSnowflakeArrayInput(
              body.public_channel_ids,
              'public_channel_ids',
            );
          }
          if (body.guard_only_channel_ids !== undefined) {
            guardOnlyChannelIds = parseSnowflakeArrayInput(
              body.guard_only_channel_ids,
              'guard_only_channel_ids',
            );
          }
          if (body.ticket_panel_channel_id !== undefined && body.ticket_panel_channel_id !== null) {
            ticketPanelChannelId = parseSnowflakeId(
              body.ticket_panel_channel_id,
              'ticket_panel_channel_id',
            );
          }
          if (body.staff_role_ids !== undefined) {
            staffRoleIds = parseSnowflakeArrayInput(body.staff_role_ids, 'staff_role_ids');
          }
          if (body.trusted_role_ids !== undefined) {
            trustedRoleIds = parseSnowflakeArrayInput(body.trusted_role_ids, 'trusted_role_ids');
          }
          if (body.admin_discord_user_ids !== undefined) {
            adminDiscordUserIds = parseSnowflakeArrayInput(
              body.admin_discord_user_ids,
              'admin_discord_user_ids',
            );
          }
          if (body.forbidden_terms !== undefined) {
            forbiddenTerms = parseStringArrayInput(body.forbidden_terms, 'forbidden_terms');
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

        const autoThreadOnReply =
          body.auto_thread_on_reply === undefined ? true : Boolean(body.auto_thread_on_reply);
        const debounceSecs = body.debounce_secs === undefined ? 30 : Number(body.debounce_secs);
        const maxHoldSecs = body.max_hold_secs === undefined ? 90 : Number(body.max_hold_secs);
        if (
          !Number.isInteger(debounceSecs) ||
          debounceSecs < 5 ||
          debounceSecs > 300 ||
          !Number.isInteger(maxHoldSecs) ||
          maxHoldSecs < debounceSecs ||
          maxHoldSecs > 600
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

        let me;
        try {
          me = await getCurrentBotUser(botToken, deps.clientOpts);
        } catch (err) {
          const msg =
            err instanceof DiscordApiError
              ? err.description
              : 'Failed to verify bot token with Discord.';
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_bot_token',
              httpStatus: 422,
              message: msg,
            }),
          );
        }

        const botUid = me.id;
        const encrypted = encryptSlot(botToken);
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

        const now = new Date();
        let created: typeof discordBots.$inferSelect | undefined;
        try {
          const [inserted] = await db
            .insert(discordBots)
            .values({
              orgId,
              siteId,
              botUid,
              applicationId:
                typeof body.application_id === 'string' ? body.application_id.trim() || null : null,
              botUsername: me.username,
              guildId,
              encryptedBotToken: encrypted.ciphertext,
              ciphertextKeyId: encrypted.ciphertextKeyId,
              ticketCategoryIdsJson: ticketCategoryIds,
              forumChannelIdsJson: forumChannelIds,
              publicChannelIdsJson: publicChannelIds,
              guardOnlyChannelIdsJson: guardOnlyChannelIds,
              ticketPanelChannelId,
              staffRoleIdsJson: staffRoleIds,
              trustedRoleIdsJson: trustedRoleIds,
              adminDiscordUserIdsJson: adminDiscordUserIds,
              forbiddenTermsJson: forbiddenTerms,
              autoThreadOnReply,
              debounceSecs,
              maxHoldSecs,
              status: 'paused',
              lastError: null,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing({ target: discordBots.botUid })
            .returning();
          created = inserted;
        } catch (err) {
          const code =
            (err as { code?: string; cause?: { code?: string } })?.code ??
            (err as { cause?: { code?: string } })?.cause?.code;
          if (code === '23505') {
            created = undefined;
          } else {
            throw err;
          }
        }
        if (!created) {
          return sendApiError(
            res,
            new ApiError({
              code: 'discord_bot_uid_already_registered',
              httpStatus: 409,
              message: 'This Discord bot is already linked to another site.',
            }),
          );
        }

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'discord.bot.create',
          targetType: 'discord_bot',
          targetId: created.id,
          metadata: { botUid, botUsername: me.username, guildId },
        });

        return res.status(201).json({ bot: serializeDiscordBot(created) });
      }

      res.setHeader('Allow', 'GET, POST');
      return sendApiError(
        res,
        new ApiError({
          code: 'method_not_allowed',
          httpStatus: 405,
          message: 'Method not allowed. Supported: GET, POST.',
          detail: { allow: ['GET', 'POST'] },
        }),
      );
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord bots',
      logContext: (req) => ({ site: req.query.id, operator: req.user?.email }),
    },
  );
}

export const handler = createDiscordBotsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/bots/')({
  server: { handlers: allMethods(routeHandler) },
});
