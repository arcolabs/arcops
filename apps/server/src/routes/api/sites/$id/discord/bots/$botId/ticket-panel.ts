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
import { logAudit } from '@/lib/audit';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { isValidDiscordSnowflake } from '@/lib/discord/bots';
import { DiscordApiError, type DiscordClientOptions } from '@/lib/discord/client';
import { publishTicketPanel } from '@/lib/discord/tickets';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createDiscordBotTicketPanelHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    publishTicketPanelFn?: typeof publishTicketPanel;
    clientOpts?: DiscordClientOptions;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    requireAdmin?: typeof requireCurrentOrgAdminActor;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const decryptFn = deps.decryptTokenFn ?? decrypt;
  const publishFn = deps.publishTicketPanelFn ?? publishTicketPanel;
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
      if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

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

      const channelId = bot.ticketPanelChannelId?.trim() ?? '';
      if (!isValidDiscordSnowflake(channelId)) {
        return sendApiError(
          res,
          new ApiError({
            code: 'ticket_panel_channel_not_configured',
            httpStatus: 422,
            message: 'Configure a valid Ticket Panel Channel ID before publishing the panel.',
          }),
        );
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 256) : undefined;
      const description =
        typeof body.description === 'string' ? body.description.trim().slice(0, 4000) : undefined;
      const buttonLabel =
        typeof body.button_label === 'string' ? body.button_label.trim().slice(0, 80) : undefined;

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

      try {
        const result = await publishFn({
          token,
          channelId,
          title: title || undefined,
          description: description || undefined,
          buttonLabel: buttonLabel || undefined,
          clientOpts: deps.clientOpts,
        });

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'discord.bot.publish_ticket_panel',
          targetType: 'discord_bot',
          targetId: bot.id,
          metadata: {
            botUid: bot.botUid,
            channelId: result.channelId,
            messageId: result.messageId,
          },
        });

        return res.status(200).json({
          ok: true,
          channel_id: result.channelId,
          message_id: result.messageId,
        });
      } catch (err) {
        const status =
          err instanceof DiscordApiError && err.httpStatus >= 400 && err.httpStatus < 500
            ? 422
            : 502;
        const msg =
          err instanceof DiscordApiError
            ? err.description
            : 'Failed to publish Discord ticket panel.';
        return sendApiError(
          res,
          new ApiError({
            code: 'discord_ticket_panel_publish_failed',
            httpStatus: status,
            message: msg.slice(0, 200),
          }),
        );
      }
    },
    {
      fallbackCode: 'internal',
      logLabel: 'discord bot ticket panel',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDiscordBotTicketPanelHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/discord/bots/$botId/ticket-panel')({
  server: { handlers: allMethods(routeHandler) },
});
