import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { telegramBots } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  resolveTelegramWebhookBaseUrl,
  serializeTelegramBot,
  telegramWebhookPath,
} from '@/lib/telegram/bots';
import { deleteWebhook, getMe, setWebhook, TelegramApiError } from '@/lib/telegram/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

function asNumberList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
}

export function createTelegramBotActivateHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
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
        .from(telegramBots)
        .where(
          and(
            eq(telegramBots.id, botId),
            eq(telegramBots.siteId, siteId),
            eq(telegramBots.orgId, orgId),
          ),
        )
        .limit(1);

      if (!bot) {
        return sendApiError(
          res,
          new ApiError({
            code: 'telegram_bot_not_found',
            httpStatus: 404,
            message: 'Telegram bot not found.',
          }),
        );
      }

      const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (!token) {
        return sendApiError(
          res,
          new ApiError({
            code: 'telegram_token_decrypt_failed',
            httpStatus: 500,
            message: 'Stored Telegram bot token could not be decrypted.',
          }),
        );
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const wantActive = body.active !== false && body.action !== 'pause';

      if (!wantActive) {
        if (bot.ingestMode === 'webhook') {
          await deleteWebhook(token, { dropPendingUpdates: false }).catch(() => undefined);
        }
        const [paused] = await db
          .update(telegramBots)
          .set({ status: 'paused', lastError: null, updatedAt: new Date() })
          .where(eq(telegramBots.id, bot.id))
          .returning();

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'telegram.bot.pause',
          targetType: 'telegram_bot',
          targetId: bot.id,
          metadata: { botUid: bot.botUid },
        });
        return res.status(200).json({ ok: true, bot: serializeTelegramBot(paused) });
      }

      let me;
      try {
        me = await getMe(token);
      } catch (err) {
        const msg =
          err instanceof TelegramApiError
            ? err.description
            : 'Failed to verify bot token with Telegram.';
        await db
          .update(telegramBots)
          .set({ status: 'error', lastError: msg.slice(0, 500), updatedAt: new Date() })
          .where(eq(telegramBots.id, bot.id));
        return sendApiError(
          res,
          new ApiError({
            code: 'telegram_get_me_failed',
            httpStatus: 502,
            message: msg,
          }),
        );
      }

      const allowedChats = asNumberList(bot.allowedChatIdsJson);
      const monitorsGroups =
        allowedChats.some((chatId) => chatId < 0) || body.for_public_groups === true;
      if (monitorsGroups && !me.can_read_all_group_messages) {
        await db
          .update(telegramBots)
          .set({
            canReadAllGroupMessages: false,
            lastError: 'privacy_mode_enabled',
            updatedAt: new Date(),
          })
          .where(eq(telegramBots.id, bot.id));
        return sendApiError(
          res,
          new ApiError({
            code: 'telegram_privacy_mode_enabled',
            httpStatus: 422,
            message:
              'Telegram Bot Privacy Mode is still enabled in @BotFather (/setprivacy -> Disable). Disable Privacy Mode before activating group monitoring.',
          }),
        );
      }

      const targetMode =
        body.ingest_mode === 'webhook' || body.ingest_mode === 'polling'
          ? body.ingest_mode
          : bot.ingestMode === 'polling'
            ? 'polling'
            : 'webhook';

      let registeredWebhookUrl: string | null = null;
      try {
        if (targetMode === 'webhook') {
          const base = resolveTelegramWebhookBaseUrl(req);
          if (!base) {
            return sendApiError(
              res,
              new ApiError({
                code: 'webhook_base_url_missing',
                httpStatus: 422,
                message: 'Public URL could not be determined for setWebhook.',
              }),
            );
          }
          const expectedWebhookUrl = `${base}${telegramWebhookPath(bot.botUid)}`;
          const explicitUrl = typeof body.webhook_url === 'string' ? body.webhook_url.trim() : '';
          if (explicitUrl) {
            let parsedUrl: URL;
            let expectedParsed: URL;
            try {
              parsedUrl = new URL(explicitUrl);
              expectedParsed = new URL(expectedWebhookUrl);
            } catch {
              return sendApiError(
                res,
                new ApiError({
                  code: 'invalid_webhook_url',
                  httpStatus: 422,
                  message: 'webhook_url must be a valid HTTPS URL.',
                }),
              );
            }
            if (
              parsedUrl.protocol !== 'https:' ||
              parsedUrl.origin !== expectedParsed.origin ||
              parsedUrl.pathname !== expectedParsed.pathname
            ) {
              return sendApiError(
                res,
                new ApiError({
                  code: 'invalid_webhook_url',
                  httpStatus: 422,
                  message:
                    'webhook_url must match this Arcops instance origin and the bot webhook path.',
                }),
              );
            }
          }
          registeredWebhookUrl = expectedWebhookUrl;

          await setWebhook(token, {
            url: registeredWebhookUrl,
            secretToken: bot.webhookSecret,
            allowedUpdates: ['message', 'edited_message'],
          });
        } else {
          await deleteWebhook(token, { dropPendingUpdates: false });
        }
      } catch (err) {
        const msg =
          err instanceof TelegramApiError
            ? err.description
            : 'Failed to configure Telegram ingestion.';
        await db
          .update(telegramBots)
          .set({ status: 'error', lastError: msg.slice(0, 500), updatedAt: new Date() })
          .where(eq(telegramBots.id, bot.id));
        return sendApiError(
          res,
          new ApiError({
            code: 'telegram_activation_failed',
            httpStatus: 502,
            message: msg,
          }),
        );
      }

      const [activated] = await db
        .update(telegramBots)
        .set({
          status: 'active',
          ingestMode: targetMode,
          botUsername: me.username ?? bot.botUsername,
          canReadAllGroupMessages: me.can_read_all_group_messages,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(telegramBots.id, bot.id))
        .returning();

      await auditFn({
        user: req.user,
        req,
        siteId,
        action: 'telegram.bot.activate',
        targetType: 'telegram_bot',
        targetId: bot.id,
        metadata: {
          botUid: bot.botUid,
          ingestMode: targetMode,
          canReadAllGroupMessages: me.can_read_all_group_messages,
        },
      });

      return res.status(200).json({
        ok: true,
        bot: serializeTelegramBot(activated),
        ...(registeredWebhookUrl ? { webhook_url: registeredWebhookUrl } : {}),
      });
    },
    {
      fallbackCode: 'internal',
      logLabel: 'telegram bot activate',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createTelegramBotActivateHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/telegram/bots/$botId/activate')({
  server: { handlers: allMethods(routeHandler) },
});
