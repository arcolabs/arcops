import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { telegramBots } from '@/db/schema';
import {
  ApiError,
  badRequest,
  methodNotAllowed,
  sendApiError,
  withApiErrorBoundary,
} from '@/lib/api-error';
import { decrypt } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { getChatMember, TelegramApiError, type TelegramClientOptions } from '@/lib/telegram/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

function asChatIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const item of raw) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isSafeInteger(n) && n !== 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

export interface TelegramChatPermissionCheck {
  chat_id: number;
  status: string | null;
  can_delete_messages: boolean;
  can_restrict_members: boolean;
  ok: boolean;
  error: string | null;
}

export function createTelegramBotPermissionsHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    decryptTokenFn?: (ciphertext: string, keyId: string | null) => string | null;
    getChatMemberFn?: typeof getChatMember;
    clientOpts?: TelegramClientOptions;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const decryptFn = deps.decryptTokenFn ?? decrypt;
  const getMember = deps.getChatMemberFn ?? getChatMember;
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

      const groupChatIds = asChatIdList(bot.allowedChatIdsJson).filter((id) => id < 0);
      if (groupChatIds.length === 0) {
        return res.status(200).json({
          bot_id: bot.id,
          bot_uid: bot.botUid,
          bot_username: bot.botUsername,
          all_ok: true,
          chats: [],
        });
      }

      const token = decryptFn(bot.encryptedBotToken, bot.ciphertextKeyId);
      if (!token) {
        return sendApiError(
          res,
          new ApiError({
            code: 'telegram_token_decrypt_failed',
            httpStatus: 422,
            message: 'Stored Telegram bot token could not be decrypted.',
          }),
        );
      }

      const botUserId = Number(bot.botUid);
      if (!Number.isSafeInteger(botUserId) || botUserId <= 0) {
        return sendApiError(
          res,
          new ApiError({
            code: 'invalid_bot_uid',
            httpStatus: 422,
            message: 'Stored Telegram bot_uid is not a valid numeric Telegram user id.',
          }),
        );
      }

      const chats: TelegramChatPermissionCheck[] = [];

      for (const chatId of groupChatIds) {
        try {
          const member = await getMember(token, { chatId, userId: botUserId }, deps.clientOpts);
          const isCreator = member.status === 'creator';
          const canDelete = isCreator || member.can_delete_messages === true;
          const canRestrict = isCreator || member.can_restrict_members === true;
          const isAdminOrCreator = isCreator || member.status === 'administrator';
          chats.push({
            chat_id: chatId,
            status: member.status,
            can_delete_messages: canDelete,
            can_restrict_members: canRestrict,
            ok: isAdminOrCreator && canDelete && canRestrict,
            error: null,
          });
        } catch (err) {
          const msg =
            err instanceof TelegramApiError
              ? err.description
              : err instanceof Error
                ? err.message
                : 'getChatMember failed';
          chats.push({
            chat_id: chatId,
            status: null,
            can_delete_messages: false,
            can_restrict_members: false,
            ok: false,
            error: msg.slice(0, 200),
          });
        }
      }

      return res.status(200).json({
        bot_id: bot.id,
        bot_uid: bot.botUid,
        bot_username: bot.botUsername,
        all_ok: chats.every((c) => c.ok),
        chats,
      });
    },
    {
      fallbackCode: 'internal',
      logLabel: 'telegram bot permissions',
      logContext: (req) => ({
        site: req.query.id,
        bot: req.query.botId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createTelegramBotPermissionsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/telegram/bots/$botId/permissions')({
  server: { handlers: allMethods(routeHandler) },
});
