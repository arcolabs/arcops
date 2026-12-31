import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { discordBots } from '@/db/schema';
import {
  ApiError,
  badRequest,
  methodNotAllowed,
  sendApiError,
  withApiErrorBoundary,
} from '@/lib/api-error';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import {
  DiscordApiError,
  getGuildChannels,
  getGuildMember,
  getGuildRoles,
  type DiscordChannel,
  type DiscordClientOptions,
  type DiscordGuildMember,
  type DiscordRole,
} from '@/lib/discord/client';
import {
  checkDiscordBotChannelPermissions,
  REQUIRED_DISCORD_BOT_PERMISSIONS,
  TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS,
  type DiscordPermissionName,
} from '@/lib/discord/permissions';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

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

type DiscordChannelRole = 'ticket_category' | 'forum' | 'public' | 'guard_only' | 'ticket_panel';

function unionPermissions(
  ...lists: ReadonlyArray<readonly DiscordPermissionName[]>
): DiscordPermissionName[] {
  const out: DiscordPermissionName[] = [];
  for (const list of lists) {
    for (const perm of list) {
      if (!out.includes(perm)) out.push(perm);
    }
  }
  return out;
}

function collectConfiguredChannels(bot: typeof discordBots.$inferSelect): Array<{
  channelId: string;
  role: DiscordChannelRole;
  roles: DiscordChannelRole[];
  isTicketPanel: boolean;
}> {
  const byId = new Map<
    string,
    {
      channelId: string;
      role: DiscordChannelRole;
      roles: DiscordChannelRole[];
      isTicketPanel: boolean;
    }
  >();
  const push = (id: string, role: DiscordChannelRole) => {
    const existing = byId.get(id);
    if (existing) {
      if (!existing.roles.includes(role)) existing.roles.push(role);
      if (role === 'ticket_panel') existing.isTicketPanel = true;
      return;
    }
    byId.set(id, {
      channelId: id,
      role,
      roles: [role],
      isTicketPanel: role === 'ticket_panel',
    });
  };
  for (const id of asStringIdList(bot.ticketCategoryIdsJson)) push(id, 'ticket_category');
  for (const id of asStringIdList(bot.forumChannelIdsJson)) push(id, 'forum');
  for (const id of asStringIdList(bot.publicChannelIdsJson)) push(id, 'public');
  for (const id of asStringIdList(bot.guardOnlyChannelIdsJson)) push(id, 'guard_only');
  if (typeof bot.ticketPanelChannelId === 'string' && bot.ticketPanelChannelId.trim()) {
    push(bot.ticketPanelChannelId.trim(), 'ticket_panel');
  }
  return Array.from(byId.values());
}

export interface DiscordChannelPermissionCheck {
  channel_id: string;
  name: string | null;
  type: number | null;
  role: DiscordChannelRole;
  roles: DiscordChannelRole[];
  ok: boolean;
  permissions_bitfield: string | null;
  has_administrator: boolean;
  missing_required: DiscordPermissionName[];
  optional_present: DiscordPermissionName[];
  error: string | null;
}

export function createDiscordBotPermissionsHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    getGuildRolesFn?: typeof getGuildRoles;
    getGuildMemberFn?: typeof getGuildMember;
    getGuildChannelsFn?: typeof getGuildChannels;
    clientOpts?: DiscordClientOptions;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const decryptFn = deps.decryptTokenFn ?? decrypt;
  const fetchRoles = deps.getGuildRolesFn ?? getGuildRoles;
  const fetchMember = deps.getGuildMemberFn ?? getGuildMember;
  const fetchChannels = deps.getGuildChannelsFn ?? getGuildChannels;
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
      if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

      const siteId = Number(req.query.id);
      const botId = Number(req.query.botId);
      if (
        !Number.isSafeInteger(siteId) ||
        siteId <= 0 ||
        !Number.isSafeInteger(botId) ||
        botId <= 0
      ) {
        return badRequest(res, { code: 'invalid_ids', message: 'Invalid site or bot id.' });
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

      const configured = collectConfiguredChannels(bot);
      if (configured.length === 0) {
        return res.status(200).json({
          bot_id: bot.id,
          bot_uid: bot.botUid,
          bot_username: bot.botUsername,
          guild_id: bot.guildId,
          all_ok: true,
          has_administrator: false,
          channels: [],
        });
      }

      const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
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

      if (!/^\d{1,32}$/.test(bot.botUid) || !/^\d{1,32}$/.test(bot.guildId)) {
        return sendApiError(
          res,
          new ApiError({
            code: 'invalid_bot_identifiers',
            httpStatus: 422,
            message: 'Stored Discord bot_uid or guild_id is not a valid snowflake.',
          }),
        );
      }

      let roles: DiscordRole[];
      let member: DiscordGuildMember;
      let guildChannels: DiscordChannel[];
      try {
        [roles, member, guildChannels] = await Promise.all([
          fetchRoles(token, bot.guildId, deps.clientOpts),
          fetchMember(token, bot.guildId, bot.botUid, deps.clientOpts),
          fetchChannels(token, bot.guildId, deps.clientOpts),
        ]);
      } catch (err) {
        const msg =
          err instanceof DiscordApiError
            ? err.description
            : err instanceof Error
              ? err.message
              : 'Failed to fetch Discord guild permissions.';
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_permissions_fetch_failed',
            httpStatus: 422,
            message: msg.slice(0, 200),
          }),
        );
      }

      const channelById = new Map(guildChannels.map((ch) => [ch.id, ch]));
      const channels: DiscordChannelPermissionCheck[] = configured.map(
        ({ channelId, role, roles: channelRoles, isTicketPanel }) => {
          const requiredPerms: readonly DiscordPermissionName[] = isTicketPanel
            ? role === 'ticket_panel'
              ? TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS
              : unionPermissions(
                  REQUIRED_DISCORD_BOT_PERMISSIONS,
                  TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS,
                )
            : REQUIRED_DISCORD_BOT_PERMISSIONS;
          const ch = channelById.get(channelId);
          if (!ch) {
            return {
              channel_id: channelId,
              name: null,
              type: null,
              role,
              roles: channelRoles,
              ok: false,
              permissions_bitfield: null,
              has_administrator: false,
              missing_required: [...requiredPerms],
              optional_present: [],
              error: 'channel_not_found_in_guild',
            };
          }

          const report = checkDiscordBotChannelPermissions({
            guildId: bot.guildId,
            memberId: bot.botUid,
            memberRoleIds: member.roles ?? [],
            roles,
            overwrites: ch.permission_overwrites ?? [],
            requiredPermissions: requiredPerms,
          });

          return {
            channel_id: ch.id,
            name: ch.name ?? null,
            type: ch.type,
            role,
            roles: channelRoles,
            ok: report.ok,
            permissions_bitfield: report.permissionsBitfield,
            has_administrator: report.hasAdministrator,
            missing_required: report.missingRequired,
            optional_present: report.optionalPresent,
            error: null,
          };
        },
      );

      return res.status(200).json({
        bot_id: bot.id,
        bot_uid: bot.botUid,
        bot_username: bot.botUsername,
        guild_id: bot.guildId,
        all_ok: channels.every((c) => c.ok),
        has_administrator: channels.some((c) => c.has_administrator),
        channels,
      });
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord bot permissions',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDiscordBotPermissionsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/bots/$botId/permissions')({
  server: { handlers: allMethods(routeHandler) },
});
