import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq } from 'drizzle-orm';
import { telegramBots } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { decrypt, encryptSlot } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  parseIntegerArrayInput,
  parseStringArrayInput,
  serializeTelegramBot,
} from '@/lib/telegram/bots';
import { deleteWebhook, getMe, TelegramApiError } from '@/lib/telegram/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const handler = withApiErrorBoundary(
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

    let orgId: string | undefined;
    await withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      orgId = tdb.orgId;
    });
    if (!orgId) return;

    const [existing] = await systemDb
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

    if (!existing) {
      return sendApiError(
        res,
        new ApiError({
          code: 'telegram_bot_not_found',
          httpStatus: 404,
          message: 'Telegram bot not found.',
        }),
      );
    }

    if (req.method === 'GET') {
      return res.status(200).json({ bot: serializeTelegramBot(existing) });
    }

    if (req.method === 'PATCH' || req.method === 'DELETE') {
      if (!(await requireCurrentOrgAdminActor(req))) {
        return workspaceAdminRequired(res);
      }
    }

    if (req.method === 'PATCH') {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const updates: Partial<typeof telegramBots.$inferInsert> = {
        updatedAt: new Date(),
      };

      if (body.ingest_mode !== undefined) {
        if (body.ingest_mode !== 'webhook' && body.ingest_mode !== 'polling') {
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_ingest_mode',
              httpStatus: 422,
              message: "ingest_mode must be 'webhook' or 'polling'.",
            }),
          );
        }
        updates.ingestMode = body.ingest_mode;
      }

      try {
        if (body.allowed_chat_ids !== undefined) {
          updates.allowedChatIdsJson = parseIntegerArrayInput(
            body.allowed_chat_ids,
            'allowed_chat_ids',
          );
        }
        if (body.admin_tg_user_ids !== undefined) {
          updates.adminTgUserIdsJson = parseIntegerArrayInput(
            body.admin_tg_user_ids,
            'admin_tg_user_ids',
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
          me = await getMe(nextToken);
        } catch (err) {
          const msg =
            err instanceof TelegramApiError ? err.description : 'Failed to verify bot token.';
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_bot_token',
              httpStatus: 422,
              message: msg,
            }),
          );
        }
        if (String(me.id) !== existing.botUid) {
          return sendApiError(
            res,
            new ApiError({
              code: 'telegram_bot_uid_mismatch',
              httpStatus: 409,
              message: 'The new bot token belongs to a different Telegram bot user ID.',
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
              message: 'Could not encrypt Telegram bot token.',
            }),
          );
        }
        updates.encryptedBotToken = encrypted.ciphertext;
        updates.ciphertextKeyId = encrypted.ciphertextKeyId;
        updates.botUsername = me.username;
        updates.canReadAllGroupMessages = me.can_read_all_group_messages;
      }

      const [updated] = await systemDb
        .update(telegramBots)
        .set(updates)
        .where(
          and(
            eq(telegramBots.id, botId),
            eq(telegramBots.siteId, siteId),
            eq(telegramBots.orgId, orgId),
          ),
        )
        .returning();

      await logAudit({
        user: req.user,
        req,
        siteId,
        action: 'telegram.bot.update',
        targetType: 'telegram_bot',
        targetId: botId,
        metadata: { botUid: existing.botUid, ingestMode: updated.ingestMode },
      });

      return res.status(200).json({ bot: serializeTelegramBot(updated) });
    }

    if (req.method === 'DELETE') {
      if (existing.status === 'active' && existing.ingestMode === 'webhook') {
        const token = decrypt(existing.encryptedBotToken, existing.ciphertextKeyId);
        if (token) {
          await deleteWebhook(token, { dropPendingUpdates: false }).catch(() => undefined);
        }
      }

      await systemDb
        .delete(telegramBots)
        .where(
          and(
            eq(telegramBots.id, botId),
            eq(telegramBots.siteId, siteId),
            eq(telegramBots.orgId, orgId),
          ),
        );

      await logAudit({
        user: req.user,
        req,
        siteId,
        action: 'telegram.bot.delete',
        targetType: 'telegram_bot',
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
    logLabel: 'telegram bot item',
    logContext: (req) => ({ site: req.query.id, bot: req.query.botId, operator: req.user?.email }),
  },
);

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', PATCH: 'write', DELETE: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/telegram/bots/$botId/')({
  server: { handlers: allMethods(routeHandler) },
});
