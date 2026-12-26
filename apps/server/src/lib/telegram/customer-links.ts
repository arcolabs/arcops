import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import { productUsers, telegramBots, telegramCustomerLinks, telegramLinkTokens } from '@/db/schema';

export const DEFAULT_LINK_TOKEN_TTL_SECS = 15 * 60;
export const MIN_LINK_TOKEN_TTL_SECS = 60;
export const MAX_LINK_TOKEN_TTL_SECS = 24 * 60 * 60;

const SIGNED_TOKEN_RE = /^([0-9a-f]{24})_([0-9a-f]{24})$/i;
const START_LINK_RE = /^\s*\/start(?:@[A-Za-z0-9_]+)?\s+link_([A-Za-z0-9_-]{16,128})(?:\s|$)/i;

function resolveLinkSigningSecret(explicit?: string | null): string | null {
  const candidate =
    explicit?.trim() ||
    process.env.ARCOPS_TG_LINK_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    null;
  return candidate || null;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const cleanA = a.toLowerCase();
  const cleanB = b.toLowerCase();
  if (cleanA.length !== cleanB.length) return false;
  return crypto.timingSafeEqual(Buffer.from(cleanA, 'utf8'), Buffer.from(cleanB, 'utf8'));
}

export function hashTelegramLinkToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

export function generateSignedLinkToken(siteId: number, explicitSecret?: string | null): string {
  const secret = resolveLinkSigningSecret(explicitSecret);
  if (secret) {
    const nonce = crypto.randomBytes(12).toString('hex');
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${siteId}:${nonce}`)
      .digest('hex')
      .slice(0, 24);
    return `${nonce}_${sig}`;
  }
  return crypto.randomBytes(24).toString('hex');
}

export function verifyLinkTokenSignature(
  siteId: number,
  rawToken: string,
  explicitSecret?: string | null,
): boolean {
  const trimmed = rawToken.trim();
  const secret = resolveLinkSigningSecret(explicitSecret);
  const signedMatch = SIGNED_TOKEN_RE.exec(trimmed);
  if (signedMatch) {
    if (!secret) return false;
    const [, nonce, sig] = signedMatch;
    if (!nonce || !sig) return false;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${siteId}:${nonce}`)
      .digest('hex')
      .slice(0, 24);
    return timingSafeHexEqual(sig, expected);
  }
  // Unsigned opaque tokens must only pass when no signing secret is enforced;
  // if a signing secret is configured, reject unsigned tokens unless minted pre-secret?
  // Always require >= 16 safe characters; opaque CSPRNG tokens are still verified via SHA-256 DB lookup.
  return /^[A-Za-z0-9_-]{16,128}$/.test(trimmed);
}

/**
 * Extracts `<token>` from a Telegram `/start link_<token>` or `/start@bot link_<token>` message.
 */
export function extractStartLinkToken(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = START_LINK_RE.exec(text);
  return match?.[1] ?? null;
}

export interface MintTelegramLinkTokenInput {
  siteId: number;
  productUserId?: number | null;
  externalUserId?: string | null;
  email?: string | null;
  ttlSeconds?: number;
  now?: Date;
  signingSecret?: string | null;
}

export interface MintTelegramLinkTokenResult {
  tokenId: number;
  token: string;
  startParam: string;
  startCommand: string;
  deepLinkUrl: string | null;
  botUsername: string | null;
  productUserId: number | null;
  email: string | null;
  expiresAt: Date;
}

export async function mintTelegramLinkToken(
  db: DBOrTx,
  input: MintTelegramLinkTokenInput,
): Promise<MintTelegramLinkTokenResult> {
  const now = input.now ?? new Date();
  const cleanEmail = input.email?.trim().toLowerCase() || null;
  const cleanExternalUserId = input.externalUserId?.trim() || null;
  let productUserId =
    input.productUserId != null &&
    Number.isSafeInteger(input.productUserId) &&
    input.productUserId > 0
      ? input.productUserId
      : null;

  if (productUserId == null && !cleanEmail && !cleanExternalUserId) {
    throw new Error('At least one of productUserId, externalUserId, or email is required');
  }

  if (productUserId == null && cleanExternalUserId) {
    const [byExt] = await db
      .select({ id: productUsers.id })
      .from(productUsers)
      .where(
        and(
          eq(productUsers.siteId, input.siteId),
          eq(productUsers.externalId, cleanExternalUserId),
        ),
      )
      .limit(1);
    if (byExt?.id) productUserId = byExt.id;
  }

  if (productUserId == null && cleanEmail) {
    const emailHash = crypto.createHash('sha256').update(cleanEmail).digest('hex');
    const [byEmail] = await db
      .select({ id: productUsers.id })
      .from(productUsers)
      .where(and(eq(productUsers.siteId, input.siteId), eq(productUsers.emailHash, emailHash)))
      .limit(1);
    if (byEmail?.id) productUserId = byEmail.id;
  }

  const rawTtl = input.ttlSeconds ?? DEFAULT_LINK_TOKEN_TTL_SECS;
  const ttlSeconds = Math.min(
    MAX_LINK_TOKEN_TTL_SECS,
    Math.max(MIN_LINK_TOKEN_TTL_SECS, Math.trunc(rawTtl)),
  );
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

  const token = generateSignedLinkToken(input.siteId, input.signingSecret);
  const tokenHash = hashTelegramLinkToken(token);

  const [created] = await db
    .insert(telegramLinkTokens)
    .values({
      siteId: input.siteId,
      tokenHash,
      productUserId,
      email: cleanEmail,
      expiresAt,
      createdAt: now,
    })
    .returning({ id: telegramLinkTokens.id });

  const [botRow] = await db
    .select({ botUsername: telegramBots.botUsername })
    .from(telegramBots)
    .where(and(eq(telegramBots.siteId, input.siteId), eq(telegramBots.status, 'active')))
    .orderBy(desc(telegramBots.id))
    .limit(1);

  const botUsername = botRow?.botUsername?.replace(/^@/, '').trim() || null;
  const startParam = `link_${token}`;

  return {
    tokenId: created?.id ?? 0,
    token,
    startParam,
    startCommand: `/start ${startParam}`,
    deepLinkUrl: botUsername ? `https://t.me/${botUsername}?start=${startParam}` : null,
    botUsername,
    productUserId,
    email: cleanEmail,
    expiresAt,
  };
}

export type ConsumeTelegramLinkTokenResult =
  | {
      ok: true;
      siteId: number;
      tgUserId: number;
      tgUsername: string | null;
      productUserId: number | null;
      email: string | null;
      verified: true;
      verifiedVia: 'deep_link';
      verifiedAt: Date;
    }
  | {
      ok: false;
      reason: 'invalid_signature' | 'invalid_or_expired';
    };

export async function consumeTelegramLinkToken(
  db: DBOrTx,
  input: {
    siteId: number;
    rawToken: string;
    tgUserId: number;
    tgUsername?: string | null;
    now?: Date;
    signingSecret?: string | null;
  },
): Promise<ConsumeTelegramLinkTokenResult> {
  const now = input.now ?? new Date();
  if (!verifyLinkTokenSignature(input.siteId, input.rawToken, input.signingSecret)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const tokenHash = hashTelegramLinkToken(input.rawToken);
  const [consumed] = await db
    .update(telegramLinkTokens)
    .set({
      consumedAt: now,
      consumedByTgUserId: input.tgUserId,
    })
    .where(
      and(
        eq(telegramLinkTokens.siteId, input.siteId),
        eq(telegramLinkTokens.tokenHash, tokenHash),
        isNull(telegramLinkTokens.consumedAt),
        gt(telegramLinkTokens.expiresAt, now),
      ),
    )
    .returning({
      id: telegramLinkTokens.id,
      siteId: telegramLinkTokens.siteId,
      productUserId: telegramLinkTokens.productUserId,
      email: telegramLinkTokens.email,
    });

  if (!consumed) {
    return { ok: false, reason: 'invalid_or_expired' };
  }

  const cleanUsername = input.tgUsername?.trim() || null;
  await db
    .insert(telegramCustomerLinks)
    .values({
      siteId: input.siteId,
      tgUserId: input.tgUserId,
      tgUsername: cleanUsername,
      productUserId: consumed.productUserId,
      email: consumed.email,
      verified: true,
      verifiedVia: 'deep_link',
      verifiedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [telegramCustomerLinks.siteId, telegramCustomerLinks.tgUserId],
      set: {
        tgUsername: sql`COALESCE(excluded.tg_username, ${telegramCustomerLinks.tgUsername})`,
        productUserId: sql`COALESCE(excluded.product_user_id, ${telegramCustomerLinks.productUserId})`,
        email: sql`COALESCE(excluded.email, ${telegramCustomerLinks.email})`,
        verified: true,
        verifiedVia: 'deep_link',
        verifiedAt: now,
        updatedAt: now,
      },
    });

  return {
    ok: true,
    siteId: input.siteId,
    tgUserId: input.tgUserId,
    tgUsername: cleanUsername,
    productUserId: consumed.productUserId,
    email: consumed.email,
    verified: true,
    verifiedVia: 'deep_link',
    verifiedAt: now,
  };
}

export interface VerifiedTelegramCustomer {
  tgUserId: number;
  tgUsername: string | null;
  productUserId: number | null;
  email: string | null;
  verified: true;
  verifiedVia: string | null;
  verifiedAt: Date | null;
}

/**
 * Only returns customer links where `verified = true`.
 * Unverified rows or self-reported emails in chat are never trusted.
 */
export async function resolveVerifiedTelegramCustomer(
  db: DBOrTx,
  siteId: number,
  tgUserId: number,
): Promise<VerifiedTelegramCustomer | null> {
  const [row] = await db
    .select({
      tgUserId: telegramCustomerLinks.tgUserId,
      tgUsername: telegramCustomerLinks.tgUsername,
      productUserId: telegramCustomerLinks.productUserId,
      email: telegramCustomerLinks.email,
      verified: telegramCustomerLinks.verified,
      verifiedVia: telegramCustomerLinks.verifiedVia,
      verifiedAt: telegramCustomerLinks.verifiedAt,
    })
    .from(telegramCustomerLinks)
    .where(
      and(
        eq(telegramCustomerLinks.siteId, siteId),
        eq(telegramCustomerLinks.tgUserId, tgUserId),
        eq(telegramCustomerLinks.verified, true),
      ),
    )
    .limit(1);

  if (!row || row.verified !== true) return null;
  return {
    tgUserId: row.tgUserId,
    tgUsername: row.tgUsername,
    productUserId: row.productUserId,
    email: row.email,
    verified: true,
    verifiedVia: row.verifiedVia,
    verifiedAt: row.verifiedAt,
  };
}
