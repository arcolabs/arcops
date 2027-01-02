import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import crypto from 'crypto';
import { desc, eq } from 'drizzle-orm';
import { sites, telegramBots } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { encryptSlot } from '@/lib/crypto';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  parseIntegerArrayInput,
  parseStringArrayInput,
  serializeTelegramBot,
} from '@/lib/telegram/bots';
import { getMe, TelegramApiError } from '@/lib/telegram/client';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createTelegramBotsHandler(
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
        .where(eq(sites.id, siteId));
      if (!site || !site.orgId) {
        return sendApiError(
          res,
          new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
        );
      }

      if (req.method === 'GET') {
        const rows = await db
          .select()
          .from(telegramBots)
          .where(eq(telegramBots.siteId, siteId))
          .orderBy(desc(telegramBots.id));
        return res.status(200).json({ bots: rows.map(serializeTelegramBot) });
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

        const ingestMode =
          body.ingest_mode === undefined
            ? 'webhook'
            : body.ingest_mode === 'webhook' || body.ingest_mode === 'polling'
              ? body.ingest_mode
              : null;
        if (!ingestMode) {
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_ingest_mode',
              httpStatus: 422,
              message: "ingest_mode must be 'webhook' or 'polling'.",
            }),
          );
        }

        let allowedChatIds: number[] = [];
        let adminTgUserIds: number[] = [];
        let forbiddenTerms: string[] = [];
        try {
          if (body.allowed_chat_ids !== undefined) {
            allowedChatIds = parseIntegerArrayInput(body.allowed_chat_ids, 'allowed_chat_ids');
          }
          if (body.admin_tg_user_ids !== undefined) {
            adminTgUserIds = parseIntegerArrayInput(body.admin_tg_user_ids, 'admin_tg_user_ids');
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

        const debounceSecs = body.debounce_secs === undefined ? 45 : Number(body.debounce_secs);
        const maxHoldSecs = body.max_hold_secs === undefined ? 120 : Number(body.max_hold_secs);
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
          me = await getMe(botToken);
        } catch (err) {
          const msg =
            err instanceof TelegramApiError
              ? err.description
              : 'Failed to verify bot token with Telegram.';
          return sendApiError(
            res,
            new ApiError({
              code: 'invalid_bot_token',
              httpStatus: 422,
              message: msg,
            }),
          );
        }

        const botUid = String(me.id);
        const [existingOwner] = await db
          .select({ id: telegramBots.id, siteId: telegramBots.siteId, orgId: telegramBots.orgId })
          .from(telegramBots)
          .where(eq(telegramBots.botUid, botUid))
          .limit(1);

        if (existingOwner) {
          return sendApiError(
            res,
            new ApiError({
              code: 'telegram_bot_uid_already_registered',
              httpStatus: 409,
              message: 'This Telegram bot is already linked to another site.',
            }),
          );
        }

        const encrypted = encryptSlot(botToken);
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

        const webhookSecret = crypto.randomBytes(24).toString('hex');
        const now = new Date();
        const [created] = await db
          .insert(telegramBots)
          .values({
            orgId: site.orgId,
            siteId,
            botUid,
            botUsername: me.username,
            encryptedBotToken: encrypted.ciphertext,
            ciphertextKeyId: encrypted.ciphertextKeyId,
            webhookSecret,
            ingestMode,
            allowedChatIdsJson: allowedChatIds,
            adminTgUserIdsJson: adminTgUserIds,
            forbiddenTermsJson: forbiddenTerms,
            debounceSecs,
            maxHoldSecs,
            canReadAllGroupMessages: me.can_read_all_group_messages,
            status: 'paused',
            lastError: null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'telegram.bot.create',
          targetType: 'telegram_bot',
          targetId: created.id,
          metadata: { botUid, botUsername: me.username, ingestMode },
        });

        return res.status(201).json({ bot: serializeTelegramBot(created) });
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
      logLabel: 'telegram bots',
      logContext: (req) => ({ site: req.query.id, operator: req.user?.email }),
    },
  );
}

export const handler = createTelegramBotsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/telegram/bots/')({
  server: { handlers: allMethods(routeHandler) },
});
