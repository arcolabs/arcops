import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  discordCustomerLinks,
  discordModerationActions,
  discordModerationOverrides,
  inboxMessages,
  inboxThreads,
  productUsers,
  sites,
  stripeCharges,
  stripeCustomers,
  stripeRefunds,
  stripeSubscriptions,
  telegramModerationActions,
  telegramModerationOverrides,
} from '@/db/schema';
import { badRequest, methodNotAllowed, siteNotFound, threadNotFound } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import {
  buildVisibilityRedlines,
  getSiteFactSheet,
  isVerifiedWebWidgetIdentity,
  type SiteFactSheet,
} from '@/lib/facts';
import { resolveVerifiedTelegramCustomer } from '@/lib/telegram/customer-links';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// Customer context sidebar + CLI `--with-context` API.
// Supports Email threads (matched by counterparty email), Telegram threads
// (gated on `telegram_customer_links.verified = true`), and Discord threads
// (gated on `discord_customer_links.verified = true`).
// Unverified Telegram/Discord senders receive zero billing or cross-site thread data.

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function toIsoOrNull(val: unknown): string | null {
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? val.toISOString() : null;
  if (typeof val === 'string' && val.trim()) {
    const parsed = new Date(val);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : val;
  }
  return null;
}

export function createThreadContextHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    resolveVerifiedTgFn?: typeof resolveVerifiedTelegramCustomer;
    getFactSheetFn?: (db: typeof systemDb, siteId: number) => Promise<SiteFactSheet>;
  } = {},
) {
  return async function handler(req: any, res: any) {
    const db = deps.db ?? systemDb;
    const resolveVerifiedTg = deps.resolveVerifiedTgFn ?? resolveVerifiedTelegramCustomer;
    const loadFactSheet = deps.getFactSheetFn ?? getSiteFactSheet;
    const verifySite =
      deps.verifySiteAccess ??
      (async (r: any, response: any, targetSiteId: number) => {
        let orgId: string | undefined;
        await withTenant(r, response, async (tdb) => {
          await tdb.assertSiteInOrg(targetSiteId);
          orgId = tdb.orgId;
        });
        return orgId;
      });

    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const { id, threadId } = req.query;
    const siteId = Number(id);
    const numericThreadId = Number(threadId);
    if (
      !Number.isSafeInteger(siteId) ||
      siteId <= 0 ||
      !Number.isSafeInteger(numericThreadId) ||
      numericThreadId <= 0
    ) {
      return badRequest(res, {
        code: 'invalid_ids',
        message: 'Invalid site or thread id.',
      });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    const [site] = await db
      .select({ id: sites.id, name: sites.name, domain: sites.domain })
      .from(sites)
      .where(eq(sites.id, siteId));
    if (!site) return siteNotFound(res, siteId);

    const [thread] = await db
      .select({
        id: inboxThreads.id,
        channel: inboxThreads.channel,
        visibility: inboxThreads.visibility,
        tgChatId: inboxThreads.tgChatId,
        tgTopicId: inboxThreads.tgTopicId,
        tgUserId: inboxThreads.tgUserId,
        tgUsername: inboxThreads.tgUsername,
        externalSenderId: inboxThreads.externalSenderId,
        externalSenderHandle: inboxThreads.externalSenderHandle,
        externalUserId: inboxThreads.externalUserId,
        channelContextJson: inboxThreads.channelContextJson,
        linkedProductUserId: inboxThreads.linkedProductUserId,
        participantEmailsJson: inboxThreads.participantEmailsJson,
      })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, numericThreadId), eq(inboxThreads.siteId, siteId)));
    if (!thread) return threadNotFound(res, numericThreadId);

    const channel =
      thread.channel === 'telegram'
        ? 'telegram'
        : thread.channel === 'discord'
          ? 'discord'
          : thread.channel === 'web_widget'
            ? 'web_widget'
            : 'email';
    const visibility = thread.visibility === 'public_group' ? 'public_group' : 'private';
    const factSheet = await loadFactSheet(db, siteId);
    const dcCtx = channel === 'discord' ? asPlainObject(thread.channelContextJson) : null;
    const wwCtx = channel === 'web_widget' ? asPlainObject(thread.channelContextJson) : null;
    const dcChannelId = typeof dcCtx?.channel_id === 'string' ? dcCtx.channel_id : null;
    const dcThreadExternalId = typeof dcCtx?.thread_id === 'string' ? dcCtx.thread_id : null;
    let discordUserId: string | null = null;
    let discordUsername: string | null = null;
    if (channel === 'discord') {
      // Multi-user Discord threads must resolve speaker identity from the latest
      // inbound message (`channel_meta_json.dc_user_id`), NEVER blindly trusting
      // `thread.externalSenderId` (which stays pinned to the original thread opener).
      const [latestInbound] = await db
        .select({
          senderHandle: inboxMessages.senderHandle,
          channelMetaJson: inboxMessages.channelMetaJson,
        })
        .from(inboxMessages)
        .where(
          and(
            eq(inboxMessages.threadId, numericThreadId),
            eq(inboxMessages.siteId, siteId),
            eq(inboxMessages.direction, 'inbound'),
          ),
        )
        .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
        .limit(1);
      if (latestInbound) {
        const latestMeta = asPlainObject(latestInbound.channelMetaJson);
        discordUserId =
          typeof latestMeta?.dc_user_id === 'string' && latestMeta.dc_user_id.trim()
            ? latestMeta.dc_user_id.trim()
            : null;
        const metaUsername =
          typeof latestMeta?.dc_username === 'string' && latestMeta.dc_username.trim()
            ? latestMeta.dc_username.trim()
            : null;
        const handleUsername =
          typeof latestInbound.senderHandle === 'string' && latestInbound.senderHandle.trim()
            ? latestInbound.senderHandle.trim()
            : null;
        discordUsername = (metaUsername ?? handleUsername)?.replace(/^@/, '') ?? null;
      } else {
        discordUserId = thread.externalSenderId?.trim() || null;
        discordUsername = thread.externalSenderHandle
          ? thread.externalSenderHandle.replace(/^@/, '')
          : null;
      }
    }

    // Operator-facing Telegram moderation context (does NOT expose billing/email PII).
    const loadTelegramModerationContext = async () => {
      if (channel !== 'telegram' || thread.tgUserId == null) {
        return {
          moderation: { override: null, actions: [] },
          recent_group_messages: [] as Array<{
            id: number;
            thread_id: number;
            direction: string;
            sender_handle: string | null;
            body_text: string | null;
            received_at: string;
            is_current_thread: boolean;
          }>,
          related_tg_threads: [] as Array<{
            id: number;
            visibility: string;
            tg_chat_id: number | null;
            tg_topic_id: number | null;
            status: string;
            classification: string | null;
            last_message_at: string;
          }>,
        };
      }

      const [overrideRows, actionRows, relatedRows, groupMsgRows] = await Promise.all([
        db
          .select({
            override: telegramModerationOverrides.override,
            reason: telegramModerationOverrides.reason,
            createdByEmail: telegramModerationOverrides.createdByEmail,
            updatedAt: telegramModerationOverrides.updatedAt,
          })
          .from(telegramModerationOverrides)
          .where(
            and(
              eq(telegramModerationOverrides.orgId, orgId),
              eq(telegramModerationOverrides.siteId, siteId),
              eq(telegramModerationOverrides.tgUserId, thread.tgUserId),
            ),
          )
          .limit(1),
        db
          .select({
            id: telegramModerationActions.id,
            kind: telegramModerationActions.kind,
            action: telegramModerationActions.action,
            status: telegramModerationActions.status,
            chatId: telegramModerationActions.chatId,
            decisionIntent: telegramModerationActions.decisionIntent,
            decisionConfidence: telegramModerationActions.decisionConfidence,
            reason: telegramModerationActions.reason,
            actorEmail: telegramModerationActions.actorEmail,
            deletedMessageIdsJson: telegramModerationActions.deletedMessageIdsJson,
            noticeMessageId: telegramModerationActions.noticeMessageId,
            revertedAt: telegramModerationActions.revertedAt,
            revertedByEmail: telegramModerationActions.revertedByEmail,
            createdAt: telegramModerationActions.createdAt,
          })
          .from(telegramModerationActions)
          .where(
            and(
              eq(telegramModerationActions.orgId, orgId),
              eq(telegramModerationActions.siteId, siteId),
              eq(telegramModerationActions.tgUserId, thread.tgUserId),
            ),
          )
          .orderBy(desc(telegramModerationActions.createdAt), desc(telegramModerationActions.id))
          .limit(20),
        db
          .select({
            id: inboxThreads.id,
            visibility: inboxThreads.visibility,
            tgChatId: inboxThreads.tgChatId,
            tgTopicId: inboxThreads.tgTopicId,
            status: inboxThreads.status,
            classification: inboxThreads.classification,
            lastMessageAt: inboxThreads.lastMessageAt,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'telegram'),
              eq(inboxThreads.tgUserId, thread.tgUserId),
              ne(inboxThreads.id, numericThreadId),
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt))
          .limit(10),
        visibility === 'public_group' && thread.tgChatId != null
          ? db
              .select({
                id: inboxMessages.id,
                threadId: inboxMessages.threadId,
                direction: inboxMessages.direction,
                senderHandle: inboxMessages.senderHandle,
                bodyText: inboxMessages.bodyText,
                receivedAt: inboxMessages.receivedAt,
              })
              .from(inboxMessages)
              .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
              .where(
                and(
                  eq(inboxMessages.siteId, siteId),
                  eq(inboxThreads.siteId, siteId),
                  eq(inboxThreads.channel, 'telegram'),
                  eq(inboxThreads.tgChatId, thread.tgChatId),
                  sql`COALESCE(${inboxThreads.tgTopicId}, 0) = ${thread.tgTopicId ?? 0}`,
                ),
              )
              .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
              .limit(10)
          : Promise.resolve([]),
      ]);

      const overrideRow = overrideRows[0] ?? null;
      return {
        moderation: {
          override: overrideRow
            ? {
                override: overrideRow.override,
                reason: overrideRow.reason,
                created_by_email: overrideRow.createdByEmail,
                updated_at: toIsoOrNull(overrideRow.updatedAt) ?? '',
              }
            : null,
          actions: actionRows.map((a) => ({
            id: a.id,
            kind: a.kind,
            action: a.action,
            status: a.status,
            chat_id: a.chatId,
            decision_intent: a.decisionIntent,
            decision_confidence: a.decisionConfidence,
            reason: a.reason,
            actor_email: a.actorEmail,
            deleted_message_ids: Array.isArray(a.deletedMessageIdsJson)
              ? a.deletedMessageIdsJson
              : [],
            notice_message_id: a.noticeMessageId,
            reverted_at: toIsoOrNull(a.revertedAt),
            reverted_by_email: a.revertedByEmail,
            created_at: toIsoOrNull(a.createdAt) ?? '',
          })),
        },
        recent_group_messages: [...groupMsgRows].reverse().map((m) => ({
          id: m.id,
          thread_id: m.threadId,
          direction: m.direction,
          sender_handle: m.senderHandle,
          body_text: m.bodyText,
          received_at: toIsoOrNull(m.receivedAt) ?? '',
          is_current_thread: m.threadId === numericThreadId,
        })),
        related_tg_threads: relatedRows.map((t) => ({
          id: t.id,
          visibility: t.visibility,
          tg_chat_id: t.tgChatId,
          tg_topic_id: t.tgTopicId,
          status: t.status,
          classification: t.classification,
          last_message_at: toIsoOrNull(t.lastMessageAt) ?? '',
        })),
      };
    };

    const loadDiscordModerationContext = async () => {
      if (channel !== 'discord' || !discordUserId) {
        return {
          moderation: { override: null, actions: [] },
          recent_group_messages: [] as Array<{
            id: number;
            thread_id: number;
            direction: string;
            sender_handle: string | null;
            body_text: string | null;
            received_at: string;
            is_current_thread: boolean;
          }>,
          related_discord_threads: [] as Array<{
            id: number;
            visibility: string;
            guild_id: string | null;
            channel_id: string | null;
            thread_id_external: string | null;
            status: string;
            classification: string | null;
            last_message_at: string;
          }>,
        };
      }

      const [overrideRows, actionRows, relatedRows, groupMsgRows] = await Promise.all([
        db
          .select({
            override: discordModerationOverrides.override,
            reason: discordModerationOverrides.reason,
            createdByEmail: discordModerationOverrides.createdByEmail,
            updatedAt: discordModerationOverrides.updatedAt,
          })
          .from(discordModerationOverrides)
          .where(
            and(
              eq(discordModerationOverrides.orgId, orgId),
              eq(discordModerationOverrides.siteId, siteId),
              eq(discordModerationOverrides.discordUserId, discordUserId),
            ),
          )
          .limit(1),
        db
          .select({
            id: discordModerationActions.id,
            kind: discordModerationActions.kind,
            action: discordModerationActions.action,
            status: discordModerationActions.status,
            guildId: discordModerationActions.guildId,
            channelId: discordModerationActions.channelId,
            threadIdExternal: discordModerationActions.threadIdExternal,
            decisionIntent: discordModerationActions.decisionIntent,
            decisionConfidence: discordModerationActions.decisionConfidence,
            reason: discordModerationActions.reason,
            actorEmail: discordModerationActions.actorEmail,
            deletedMessageIdsJson: discordModerationActions.deletedMessageIdsJson,
            noticeChannelId: discordModerationActions.noticeChannelId,
            noticeMessageId: discordModerationActions.noticeMessageId,
            revertedAt: discordModerationActions.revertedAt,
            revertedByEmail: discordModerationActions.revertedByEmail,
            createdAt: discordModerationActions.createdAt,
          })
          .from(discordModerationActions)
          .where(
            and(
              eq(discordModerationActions.orgId, orgId),
              eq(discordModerationActions.siteId, siteId),
              eq(discordModerationActions.discordUserId, discordUserId),
            ),
          )
          .orderBy(desc(discordModerationActions.createdAt), desc(discordModerationActions.id))
          .limit(20),
        db
          .select({
            id: inboxThreads.id,
            visibility: inboxThreads.visibility,
            channelContextJson: inboxThreads.channelContextJson,
            status: inboxThreads.status,
            classification: inboxThreads.classification,
            lastMessageAt: inboxThreads.lastMessageAt,
          })
          .from(inboxThreads)
          .where(
            and(
              eq(inboxThreads.siteId, siteId),
              eq(inboxThreads.channel, 'discord'),
              eq(inboxThreads.externalSenderId, discordUserId),
              ne(inboxThreads.id, numericThreadId),
            ),
          )
          .orderBy(desc(inboxThreads.lastMessageAt))
          .limit(10),
        visibility === 'public_group' && dcChannelId != null
          ? db
              .select({
                id: inboxMessages.id,
                threadId: inboxMessages.threadId,
                direction: inboxMessages.direction,
                senderHandle: inboxMessages.senderHandle,
                bodyText: inboxMessages.bodyText,
                receivedAt: inboxMessages.receivedAt,
              })
              .from(inboxMessages)
              .innerJoin(inboxThreads, eq(inboxThreads.id, inboxMessages.threadId))
              .where(
                and(
                  eq(inboxMessages.siteId, siteId),
                  eq(inboxThreads.siteId, siteId),
                  eq(inboxThreads.channel, 'discord'),
                  sql`${inboxThreads.channelContextJson}->>'channel_id' = ${dcChannelId}`,
                  dcThreadExternalId
                    ? sql`${inboxThreads.channelContextJson}->>'thread_id' = ${dcThreadExternalId}`
                    : sql`COALESCE(${inboxThreads.channelContextJson}->>'is_thread', 'false') <> 'true'`,
                ),
              )
              .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
              .limit(10)
          : Promise.resolve([]),
      ]);

      const overrideRow = overrideRows[0] ?? null;
      return {
        moderation: {
          override: overrideRow
            ? {
                override: overrideRow.override,
                reason: overrideRow.reason,
                created_by_email: overrideRow.createdByEmail,
                updated_at: toIsoOrNull(overrideRow.updatedAt) ?? '',
              }
            : null,
          actions: actionRows.map((a) => ({
            id: a.id,
            kind: a.kind,
            action: a.action,
            status: a.status,
            guild_id: a.guildId,
            channel_id: a.channelId,
            thread_id_external: a.threadIdExternal,
            decision_intent: a.decisionIntent,
            decision_confidence: a.decisionConfidence,
            reason: a.reason,
            actor_email: a.actorEmail,
            deleted_message_ids: Array.isArray(a.deletedMessageIdsJson)
              ? a.deletedMessageIdsJson
              : [],
            notice_channel_id: a.noticeChannelId,
            notice_message_id: a.noticeMessageId,
            reverted_at: toIsoOrNull(a.revertedAt),
            reverted_by_email: a.revertedByEmail,
            created_at: toIsoOrNull(a.createdAt) ?? '',
          })),
        },
        recent_group_messages: [...groupMsgRows].reverse().map((m) => ({
          id: m.id,
          thread_id: m.threadId,
          direction: m.direction,
          sender_handle: m.senderHandle,
          body_text: m.bodyText,
          received_at: toIsoOrNull(m.receivedAt) ?? '',
          is_current_thread: m.threadId === numericThreadId,
        })),
        related_discord_threads: relatedRows.map((t) => {
          const rctx = asPlainObject(t.channelContextJson);
          return {
            id: t.id,
            visibility: t.visibility,
            guild_id: typeof rctx?.guild_id === 'string' ? rctx.guild_id : null,
            channel_id: typeof rctx?.channel_id === 'string' ? rctx.channel_id : null,
            thread_id_external: typeof rctx?.thread_id === 'string' ? rctx.thread_id : null,
            status: t.status,
            classification: t.classification,
            last_message_at: toIsoOrNull(t.lastMessageAt) ?? '',
          };
        }),
      };
    };

    const tgModContext =
      channel === 'telegram'
        ? await loadTelegramModerationContext()
        : {
            moderation: null,
            recent_group_messages: [],
            related_tg_threads: [],
          };
    const discordModContext =
      channel === 'discord'
        ? await loadDiscordModerationContext()
        : {
            moderation: null,
            recent_group_messages: [],
            related_discord_threads: [],
          };

    let customerEmail: string | null = null;
    let resolvedProductUserId: number | null =
      channel === 'discord' ? null : (thread.linkedProductUserId ?? null);
    let tgVerified: boolean | null = null;
    let discordVerified: boolean | null = null;
    let widgetVerified: boolean | null = null;
    let matchedCustomers: Array<typeof stripeCustomers.$inferSelect> = [];

    if (channel === 'telegram') {
      if (thread.tgUserId == null) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: false,
          tg_user_id: null,
          tg_username: thread.tgUsername ?? null,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          moderation: tgModContext.moderation,
          recent_group_messages: tgModContext.recent_group_messages,
          related_tg_threads: tgModContext.related_tg_threads,
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: false,
          }),
        });
      }

      const verifiedLink = await resolveVerifiedTg(db, siteId, thread.tgUserId);
      if (!verifiedLink) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: false,
          tg_user_id: thread.tgUserId,
          tg_username: thread.tgUsername ?? null,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          moderation: tgModContext.moderation,
          recent_group_messages: tgModContext.recent_group_messages,
          related_tg_threads: tgModContext.related_tg_threads,
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: false,
          }),
        });
      }

      tgVerified = true;
      resolvedProductUserId = verifiedLink.productUserId ?? resolvedProductUserId;
      customerEmail = verifiedLink.email?.trim().toLowerCase() ?? null;

      if (!customerEmail && resolvedProductUserId != null) {
        const [productUser] = await db
          .select({ email: productUsers.email })
          .from(productUsers)
          .where(and(eq(productUsers.siteId, siteId), eq(productUsers.id, resolvedProductUserId)))
          .limit(1);
        if (productUser?.email) {
          customerEmail = productUser.email.trim().toLowerCase();
        }
      }
    } else if (channel === 'discord') {
      if (!discordUserId) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: null,
          discord_verified: false,
          discord_user_id: null,
          discord_username: discordUsername,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          moderation: discordModContext.moderation,
          recent_group_messages: discordModContext.recent_group_messages,
          related_discord_threads: discordModContext.related_discord_threads,
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: null,
            discordVerified: false,
          }),
        });
      }

      const [verifiedDcLink] = await db
        .select({
          productUserId: discordCustomerLinks.productUserId,
          email: discordCustomerLinks.email,
        })
        .from(discordCustomerLinks)
        .where(
          and(
            eq(discordCustomerLinks.siteId, siteId),
            eq(discordCustomerLinks.discordUserId, discordUserId),
            eq(discordCustomerLinks.verified, true),
          ),
        )
        .limit(1);

      if (!verifiedDcLink) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: null,
          discord_verified: false,
          discord_user_id: discordUserId,
          discord_username: discordUsername,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          moderation: discordModContext.moderation,
          recent_group_messages: discordModContext.recent_group_messages,
          related_discord_threads: discordModContext.related_discord_threads,
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: null,
            discordVerified: false,
          }),
        });
      }

      discordVerified = true;
      resolvedProductUserId = verifiedDcLink.productUserId ?? null;
      customerEmail = verifiedDcLink.email?.trim().toLowerCase() ?? null;

      if (!customerEmail && resolvedProductUserId != null) {
        const [productUser] = await db
          .select({ email: productUsers.email })
          .from(productUsers)
          .where(and(eq(productUsers.siteId, siteId), eq(productUsers.id, resolvedProductUserId)))
          .limit(1);
        if (productUser?.email) {
          customerEmail = productUser.email.trim().toLowerCase();
        }
      }
    } else if (channel === 'web_widget') {
      widgetVerified = isVerifiedWebWidgetIdentity({
        externalUserId: thread.externalUserId,
        channelContextJson: wwCtx,
      });
      if (!widgetVerified) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: null,
          widget_verified: false,
          external_user_id: thread.externalUserId ?? null,
          customer_matched: false,
          product_user_id: null,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          moderation: null,
          recent_group_messages: [],
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: null,
            widgetVerified: false,
          }),
        });
      }
      const verifiedEmail =
        typeof wwCtx?.user_email === 'string' && wwCtx.user_email.trim()
          ? wwCtx.user_email.trim().toLowerCase()
          : null;
      customerEmail = verifiedEmail;
    } else {
      const participants: string[] = Array.isArray(thread.participantEmailsJson)
        ? (thread.participantEmailsJson as string[])
        : JSON.parse((thread.participantEmailsJson as string) || '[]');
      const siteDomain = site.domain.toLowerCase();
      const counterparties = participants
        .filter((e): e is string => typeof e === 'string')
        .map((e) => e.toLowerCase())
        .filter((e) => !e.endsWith('@' + siteDomain));

      if (counterparties.length === 0) {
        return res.status(200).json({
          channel,
          visibility,
          tg_verified: null,
          tg_user_id: null,
          tg_username: null,
          customer_matched: false,
          product_user_id: resolvedProductUserId,
          counterparty_email: null,
          stripe: { matched: false },
          attribution: null,
          other_threads: [],
          moderation: tgModContext.moderation,
          recent_group_messages: tgModContext.recent_group_messages,
          related_tg_threads: tgModContext.related_tg_threads,
          fact_sheet: factSheet,
          visibility_redlines: buildVisibilityRedlines({
            channel,
            visibility,
            tgVerified: null,
          }),
        });
      }

      customerEmail = counterparties[0];
      for (const email of counterparties) {
        const rows = await db
          .select()
          .from(stripeCustomers)
          .where(
            and(
              eq(stripeCustomers.siteId, siteId),
              sql`LOWER(${stripeCustomers.email}) = ${email}`,
            ),
          )
          .orderBy(asc(stripeCustomers.createdAt));
        if (rows.length > 0) {
          matchedCustomers = rows;
          customerEmail = email;
          break;
        }
      }
    }

    if (matchedCustomers.length === 0 && (customerEmail || resolvedProductUserId != null)) {
      const lookupPredicates: SQL[] = [];
      if (customerEmail) {
        lookupPredicates.push(sql`LOWER(${stripeCustomers.email}) = ${customerEmail}`);
      }
      if (resolvedProductUserId != null) {
        lookupPredicates.push(eq(stripeCustomers.productUserId, resolvedProductUserId));
      }
      if (lookupPredicates.length > 0) {
        matchedCustomers = await db
          .select()
          .from(stripeCustomers)
          .where(
            and(
              eq(stripeCustomers.siteId, siteId),
              lookupPredicates.length === 1 ? lookupPredicates[0]! : or(...lookupPredicates),
            ),
          )
          .orderBy(asc(stripeCustomers.createdAt));
      }
    }

    let stripeInfo: Record<string, unknown> = { matched: false };
    let attribution: Record<string, unknown> | null = null;
    if (matchedCustomers.length > 0) {
      const customerIds = matchedCustomers.map((c) => c.stripeCustomerId);
      const primaryCustomer = matchedCustomers[0]!;
      const [grossRows, refundRows, subscriptionRows] = await Promise.all([
        db
          .select({ total: sql<number>`COALESCE(SUM(${stripeCharges.amountCents}), 0)` })
          .from(stripeCharges)
          .where(
            and(
              eq(stripeCharges.siteId, siteId),
              inArray(stripeCharges.stripeCustomerId, customerIds),
              eq(stripeCharges.status, 'succeeded'),
            ),
          ),
        db
          .select({
            refundTotal: sql<number>`COALESCE(SUM(CASE
            WHEN ${stripeRefunds.kind} = 'refund'
              AND (${stripeRefunds.status} = 'succeeded' OR ${stripeRefunds.status} IS NULL)
            THEN ${stripeRefunds.amountCents} ELSE 0 END), 0)`,
            disputeWithdrawn: sql<number>`COALESCE(SUM(CASE
            WHEN ${stripeRefunds.kind} = 'dispute_withdrawn'
            THEN ${stripeRefunds.amountCents} ELSE 0 END), 0)`,
            disputeReversed: sql<number>`COALESCE(SUM(CASE
            WHEN ${stripeRefunds.kind} = 'dispute_reversed'
            THEN ${stripeRefunds.amountCents} ELSE 0 END), 0)`,
            n: sql<number>`COUNT(*) FILTER (
            WHERE ${stripeRefunds.kind} = 'refund'
              AND (${stripeRefunds.status} = 'succeeded' OR ${stripeRefunds.status} IS NULL)
          )`,
          })
          .from(stripeRefunds)
          .innerJoin(
            stripeCharges,
            and(
              eq(stripeCharges.siteId, stripeRefunds.siteId),
              eq(stripeCharges.stripeChargeId, stripeRefunds.stripeChargeId),
            ),
          )
          .where(
            and(
              eq(stripeRefunds.siteId, Number(id)),
              eq(stripeCharges.siteId, Number(id)),
              inArray(stripeCharges.stripeCustomerId, customerIds),
            ),
          ),
        db
          .select()
          .from(stripeSubscriptions)
          .where(
            and(
              eq(stripeSubscriptions.siteId, siteId),
              inArray(stripeSubscriptions.stripeCustomerId, customerIds),
            ),
          )
          .orderBy(
            sql`CASE WHEN ${stripeSubscriptions.status} IN ('active', 'trialing', 'past_due') THEN 0 ELSE 1 END`,
            desc(stripeSubscriptions.startedAt),
          )
          .limit(1),
      ]);

      const gross = grossRows[0];
      const refund = refundRows[0];
      const sub = subscriptionRows[0];

      const grossTotal = Number(gross?.total ?? 0);
      const refundTotal = Number(refund?.refundTotal ?? 0);
      const disputeWithdrawn = Number(refund?.disputeWithdrawn ?? 0);
      const disputeReversed = Number(refund?.disputeReversed ?? 0);
      const refundCount = Number(refund?.n ?? 0);

      stripeInfo = {
        matched: true,
        customer_id: primaryCustomer.stripeCustomerId,
        customer_ids: customerIds,
        email: primaryCustomer.email ?? customerEmail,
        first_seen: primaryCustomer.createdAt,
        lifetime_gross_cents: grossTotal,
        lifetime_refund_cents: refundTotal,
        lifetime_dispute_withdrawn_cents: disputeWithdrawn,
        lifetime_dispute_reversed_cents: disputeReversed,
        lifetime_net_cents: grossTotal - refundTotal - disputeWithdrawn + disputeReversed,
        refund_count: refundCount,
        subscription: sub
          ? {
              status: sub.status,
              mrr_cents: sub.mrrCents,
              plan_interval: sub.planInterval,
              plan_amount_cents: sub.planAmountCents,
              started_at: sub.startedAt,
              current_period_end: sub.currentPeriodEnd,
              cancel_at_period_end: sub.cancelAtPeriodEnd,
            }
          : null,
      };
      attribution = {
        first: {
          source: primaryCustomer.firstUtmSource,
          medium: primaryCustomer.firstUtmMedium,
          campaign: primaryCustomer.firstUtmCampaign,
          referrer: primaryCustomer.firstReferrerDomain,
          landing: primaryCustomer.firstLandingPath,
        },
        last: {
          source: primaryCustomer.lastUtmSource,
          medium: primaryCustomer.lastUtmMedium,
          campaign: primaryCustomer.lastUtmCampaign,
          referrer: primaryCustomer.lastReferrerDomain,
          landing: primaryCustomer.lastLandingPath,
        },
      };
    }

    const threadMatchFilters: SQL[] = [];
    if (customerEmail) {
      threadMatchFilters.push(
        sql`${inboxThreads.participantEmailsJson} @> ${JSON.stringify([customerEmail])}::jsonb`,
      );
    }
    if (tgVerified === true && thread.tgUserId != null) {
      threadMatchFilters.push(
        and(eq(inboxThreads.channel, 'telegram'), eq(inboxThreads.tgUserId, thread.tgUserId))!,
      );
    }
    if (discordVerified === true && discordUserId != null) {
      threadMatchFilters.push(
        and(eq(inboxThreads.channel, 'discord'), eq(inboxThreads.externalSenderId, discordUserId))!,
      );
    }

    if (channel === 'web_widget' && widgetVerified === true && thread.externalUserId) {
      threadMatchFilters.push(
        and(
          eq(inboxThreads.channel, 'web_widget'),
          eq(inboxThreads.externalUserId, thread.externalUserId),
        )!,
      );
    }
    const otherThreads =
      threadMatchFilters.length > 0
        ? await db
            .select({
              id: inboxThreads.id,
              channel: inboxThreads.channel,
              subject: inboxThreads.subject,
              status: inboxThreads.status,
              last_message_at: inboxThreads.lastMessageAt,
              site_id: sites.id,
              site_name: sites.name,
              site_domain: sites.domain,
            })
            .from(inboxThreads)
            .innerJoin(sites, eq(sites.id, inboxThreads.siteId))
            .where(
              and(
                threadMatchFilters.length === 1
                  ? threadMatchFilters[0]!
                  : or(...threadMatchFilters),
                ne(inboxThreads.id, numericThreadId),
                isNull(sites.archivedAt),
                eq(sites.orgId, orgId),
              ),
            )
            .orderBy(desc(inboxThreads.lastMessageAt))
            .limit(10)
        : [];

    const customerMatched =
      Boolean(stripeInfo.matched) ||
      resolvedProductUserId != null ||
      tgVerified === true ||
      discordVerified === true ||
      (channel === 'web_widget' && widgetVerified === true);

    if (channel === 'web_widget') {
      return res.status(200).json({
        channel,
        visibility,
        tg_verified: null,
        widget_verified: widgetVerified === true,
        external_user_id: thread.externalUserId ?? null,
        customer_matched: customerMatched,
        product_user_id: resolvedProductUserId,
        counterparty_email: customerEmail,
        stripe: stripeInfo,
        attribution,
        other_threads: otherThreads,
        moderation: null,
        recent_group_messages: [],
        fact_sheet: factSheet,
        visibility_redlines: buildVisibilityRedlines({
          channel,
          visibility,
          tgVerified: null,
          widgetVerified,
        }),
      });
    }

    if (channel === 'discord') {
      return res.status(200).json({
        channel,
        visibility,
        tg_verified: null,
        discord_verified: discordVerified,
        discord_user_id: discordUserId,
        discord_username: discordUsername,
        customer_matched: customerMatched,
        product_user_id: resolvedProductUserId,
        counterparty_email: customerEmail,
        stripe: stripeInfo,
        attribution,
        other_threads: otherThreads,
        moderation: discordModContext.moderation,
        recent_group_messages: discordModContext.recent_group_messages,
        related_discord_threads: discordModContext.related_discord_threads,
        fact_sheet: factSheet,
        visibility_redlines: buildVisibilityRedlines({
          channel,
          visibility,
          tgVerified: null,
          discordVerified,
        }),
      });
    }

    return res.status(200).json({
      channel,
      visibility,
      tg_verified: tgVerified,
      tg_user_id: channel === 'telegram' ? (thread.tgUserId ?? null) : null,
      tg_username: channel === 'telegram' ? (thread.tgUsername ?? null) : null,
      customer_matched: customerMatched,
      product_user_id: resolvedProductUserId,
      counterparty_email: customerEmail,
      stripe: stripeInfo,
      attribution,
      other_threads: otherThreads,
      moderation: tgModContext.moderation,
      recent_group_messages: tgModContext.recent_group_messages,
      related_tg_threads: tgModContext.related_tg_threads,
      fact_sheet: factSheet,
      visibility_redlines: buildVisibilityRedlines({
        channel,
        visibility,
        tgVerified,
      }),
    });
  };
}

export const handler = createThreadContextHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  requireFeature: 'unified_inbox',
  allowAgentRuntime: true,
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/context')({
  server: { handlers: allMethods(routeHandler) },
});
