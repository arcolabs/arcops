import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { discordBots } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import {
  DiscordApiError,
  getGuildChannels,
  getGuildRoles,
  type DiscordClientOptions,
} from '@/lib/discord/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createDiscordBotChannelsHandler(
  deps: {
    db?: typeof systemDb;
    clientOpts?: DiscordClientOptions;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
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
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return sendApiError(
          res,
          new ApiError({
            code: 'method_not_allowed',
            httpStatus: 405,
            message: 'Method not allowed. GET is required.',
            detail: { allow: ['GET'] },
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

      const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (!token) {
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_token_decrypt_failed',
            httpStatus: 422,
            message: 'Stored Discord bot token could not be decrypted.',
          }),
        );
      }

      try {
        const [channels, roles] = await Promise.all([
          getGuildChannels(token, bot.guildId, deps.clientOpts),
          getGuildRoles(token, bot.guildId, deps.clientOpts),
        ]);
        const sortedChannels = [...channels].sort(
          (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.id.localeCompare(b.id),
        );
        const sortedRoles = [...roles].sort(
          (a, b) => (b.position ?? 0) - (a.position ?? 0) || a.id.localeCompare(b.id),
        );
        return res.status(200).json({
          bot_id: bot.id,
          guild_id: bot.guildId,
          channels: sortedChannels.map((c) => ({
            id: c.id,
            name: c.name ?? null,
            type: c.type,
            parent_id: c.parent_id ?? null,
            position: c.position ?? 0,
          })),
          roles: sortedRoles.map((r) => ({
            id: r.id,
            name: r.name,
            permissions: r.permissions,
            position: r.position ?? 0,
            managed: r.managed === true,
          })),
        });
      } catch (err) {
        const status =
          err instanceof DiscordApiError && err.httpStatus >= 400 && err.httpStatus < 500
            ? 422
            : 502;
        const msg =
          err instanceof DiscordApiError
            ? err.description
            : 'Failed to fetch Discord guild channels and roles.';
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_guild_fetch_failed',
            httpStatus: status,
            message: msg,
          }),
        );
      }
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord bot channels',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDiscordBotChannelsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/bots/$botId/channels')({
  server: { handlers: allMethods(routeHandler) },
});
