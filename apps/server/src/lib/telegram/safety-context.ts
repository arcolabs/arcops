import { and, desc, eq } from 'drizzle-orm';
import { inboxMessages, telegramBots } from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { collectAllowedTelegramHandles } from '@/lib/inbox-safety';

export interface TelegramThreadSafetyContext {
  botUsername: string | null;
  allowedTgHandles: string[];
  forbiddenTerms: string[] | undefined;
}

/**
 * Resolves the site's bot handle, forbidden terms, and fallback thread author
 * handles for public-group safety checks without duplicating query logic.
 */
export async function resolveTelegramThreadSafetyContext(
  db: DBOrTx,
  input: {
    siteId: number;
    threadId: number;
    tgBotId: number | null;
    tgUsername: string | null;
  },
): Promise<TelegramThreadSafetyContext> {
  const [bot] = await db
    .select({
      botUsername: telegramBots.botUsername,
      forbiddenTermsJson: telegramBots.forbiddenTermsJson,
    })
    .from(telegramBots)
    .where(
      input.tgBotId
        ? and(eq(telegramBots.id, input.tgBotId), eq(telegramBots.siteId, input.siteId))
        : and(eq(telegramBots.siteId, input.siteId), eq(telegramBots.status, 'active')),
    )
    .orderBy(desc(telegramBots.id))
    .limit(1);

  const fallbackAuthorHandles: Array<string | null | undefined> = [];
  if (!input.tgUsername) {
    const inboundRows = await db
      .select({
        senderHandle: inboxMessages.senderHandle,
        channelMetaJson: inboxMessages.channelMetaJson,
      })
      .from(inboxMessages)
      .where(
        and(
          eq(inboxMessages.threadId, input.threadId),
          eq(inboxMessages.siteId, input.siteId),
          eq(inboxMessages.direction, 'inbound'),
        ),
      )
      .orderBy(desc(inboxMessages.id))
      .limit(10);
    for (const m of inboundRows) {
      fallbackAuthorHandles.push(m.senderHandle);
      const metaUsername =
        m.channelMetaJson && typeof m.channelMetaJson === 'object'
          ? (m.channelMetaJson as { tg_username?: unknown }).tg_username
          : null;
      if (typeof metaUsername === 'string') fallbackAuthorHandles.push(metaUsername);
    }
  }

  const forbiddenTerms = Array.isArray(bot?.forbiddenTermsJson)
    ? bot.forbiddenTermsJson.filter((v): v is string => typeof v === 'string')
    : undefined;

  return {
    botUsername: bot?.botUsername ?? null,
    allowedTgHandles: collectAllowedTelegramHandles({
      tgUsername: input.tgUsername,
      botUsername: bot?.botUsername,
      extraHandles: fallbackAuthorHandles,
    }),
    forbiddenTerms,
  };
}
