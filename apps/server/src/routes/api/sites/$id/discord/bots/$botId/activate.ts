import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { discordBots } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { serializeDiscordBot } from '@/lib/discord/bots';
import {
  DiscordApiError,
  getCurrentBotUser,
  type DiscordClientOptions,
} from '@/lib/discord/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createDiscordBotActivateHandler(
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
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendApiError(
          res,
          new ApiError({
            code: 'method_not_allowed',
            httpStatus: 405,
            message: 'Method not allowed. POST is required.',
            detail: { allow: ['POST'] },
          }),
        );
      }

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

      if (!(await requireAdmin(req))) {
        return workspaceAdminRequired(res);
      }

      const [bot] = await db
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

      if (!bot) {
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_bot_not_found',
            httpStatus: 404,
            message: 'Discord bot not found.',
          }),
        );
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const wantActive = body.active !== false && body.action !== 'pause';

      if (!wantActive) {
        const [paused] = await db
          .update(discordBots)
          .set({ status: 'paused', lastError: null, updatedAt: new Date() })
          .where(
            and(
              eq(discordBots.id, bot.id),
              eq(discordBots.siteId, siteId),
              eq(discordBots.orgId, orgId),
            ),
          )
          .returning();

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'discord.bot.pause',
          targetType: 'discord_bot',
          targetId: bot.id,
          metadata: { botUid: bot.botUid },
        });
        return res.status(200).json({ ok: true, bot: serializeDiscordBot(paused) });
      }

      const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (!token) {
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_token_decrypt_failed',
            httpStatus: 500,
            message: 'Stored Discord bot token could not be decrypted.',
          }),
        );
      }

      let me;
      try {
        me = await getCurrentBotUser(token, deps.clientOpts);
      } catch (err) {
        const msg =
          err instanceof DiscordApiError
            ? err.description
            : 'Failed to verify bot token with Discord.';
        await db
          .update(discordBots)
          .set({ status: 'error', lastError: msg.slice(0, 500), updatedAt: new Date() })
          .where(
            and(
              eq(discordBots.id, bot.id),
              eq(discordBots.siteId, siteId),
              eq(discordBots.orgId, orgId),
            ),
          );
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_verify_failed',
            httpStatus: 502,
            message: msg,
          }),
        );
      }

      const [activated] = await db
        .update(discordBots)
        .set({
          status: 'active',
          botUsername: me.username ?? bot.botUsername,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(discordBots.id, bot.id),
            eq(discordBots.siteId, siteId),
            eq(discordBots.orgId, orgId),
          ),
        )
        .returning();

      await auditFn({
        user: req.user,
        req,
        siteId,
        action: 'discord.bot.activate',
        targetType: 'discord_bot',
        targetId: bot.id,
        metadata: { botUid: bot.botUid, guildId: bot.guildId },
      });

      return res.status(200).json({ ok: true, bot: serializeDiscordBot(activated) });
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord bot activate',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDiscordBotActivateHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/bots/$botId/activate')({
  server: { handlers: allMethods(routeHandler) },
});
