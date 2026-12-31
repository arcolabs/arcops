import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  inboxMessages,
  inboxThreads,
  siteWebWidgets,
  sites,
  type WebWidgetTheme,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { ApiError } from '@/lib/api-error';
import { isSelfHostedMode } from '@/lib/auth-policy';
import { encryptSlot } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import { maybeAutoEnqueueDraftReplyJob } from '@/lib/agent-jobs';
import { maybeEnqueueInboxDecision } from '@/lib/inbox-decision-runner';
import { publish as publishInboxEvent } from '@/lib/inbox-bus';
import { decodeInboxCursor, encodeInboxCursor } from '@/lib/inbox-cursor';
import { deleteObject, putAttachment } from '@/lib/r2';
import { rateLimit } from '@/lib/rate-limit';
import {
  buildWidgetAttachmentUploadKey,
  WIDGET_DEFAULT_MAX_ATTACHMENT_BYTES,
  WIDGET_MAX_ATTACHMENT_BYTES_CAP,
  WIDGET_MIN_ATTACHMENT_BYTES,
  type ValidatedWidgetAttachment,
} from './attachments';
import {
  generateGuestId,
  generateWidgetPublicKey,
  generateWidgetSigningSecret,
  guestExternalUserId,
  isValidWidgetPublicKey,
  normalizeAndValidateGuestEmail,
  normalizeWidgetIdentityInput,
  resolveActiveWidgetSecrets,
  signWidgetGuestToken,
  signWidgetSessionToken,
  verifyWidgetGuestToken,
  verifyWidgetIdentitySignature,
  type WidgetIdentityInput,
  type WidgetSecretRecord,
} from './auth';
import { disconnectGuestSubscribers, publishWidgetEvent, revokeSiteWidgetStreams } from './bus';
import {
  isWidgetGuestOriginAllowed,
  normalizeWidgetOriginList,
  resolveWidgetAllowedOrigins,
} from './origins';

export const widgetThemeSchema = z
  .object({
    accentColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Accent color must be #RRGGBB hex.')
      .optional(),
    appearance: z.enum(['auto', 'light', 'dark']).optional(),
    position: z.enum(['bottom-right', 'bottom-left']).optional(),
    title: z.string().trim().max(60).nullable().optional(),
    greeting: z.string().trim().max(240).nullable().optional(),
    hideBranding: z.boolean().optional(),
  })
  .strict();

export const upsertWidgetConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    requireVerifiedIdentity: z.boolean().optional(),
    allowedOrigins: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
    theme: widgetThemeSchema.optional(),
    maxAttachmentBytes: z
      .number()
      .int()
      .min(WIDGET_MIN_ATTACHMENT_BYTES)
      .max(WIDGET_MAX_ATTACHMENT_BYTES_CAP)
      .optional(),
  })
  .strict();

export const rotateWidgetSecretSchema = z
  .object({
    graceHours: z.number().int().min(0).max(168).default(24),
  })
  .strict();

export interface CustomerAttachmentDto {
  idx: number;
  filename: string;
  contentType: string;
  size: number;
  url: string;
}

export interface CustomerMessageDto {
  id: number;
  direction: 'inbound' | 'outbound';
  senderLabel: string;
  bodyText: string;
  createdAt: string;
  attachments: CustomerAttachmentDto[];
}

export interface CustomerThreadSummaryDto {
  id: number;
  subject: string | null;
  status: string;
  lastMessageAt: string;
  createdAt: string;
  messageCount: number;
  latestSnippet: string | null;
  latestDirection: 'inbound' | 'outbound' | null;
}

export interface CustomerThreadDetailDto {
  id: number;
  subject: string | null;
  status: string;
  lastMessageAt: string;
  createdAt: string;
  messages: CustomerMessageDto[];
}

export interface WidgetPublicInfo {
  publicKey: string;
  siteName: string;
  theme: WebWidgetTheme;
  maxAttachmentBytes: number;
}

export interface WidgetFrameConfig {
  publicKey: string;
  enabled: boolean;
  allowGuest: boolean;
  siteName: string;
  siteDomain: string;
  logoUrl: string;
  allowedOrigins: string[];
  theme: WebWidgetTheme;
  maxAttachmentBytes: number;
}

interface RawAttachmentRecord {
  filename?: string;
  content_type?: string;
  size?: number;
  storage_key?: string;
  disposition?: string;
}

function asTheme(raw: unknown): WebWidgetTheme {
  const parsed = widgetThemeSchema.safeParse(raw ?? {});
  if (!parsed.success) return {};
  const out: WebWidgetTheme = {};
  if (parsed.data.accentColor) out.accentColor = parsed.data.accentColor;
  if (parsed.data.appearance) out.appearance = parsed.data.appearance;
  if (parsed.data.position) out.position = parsed.data.position;
  if (typeof parsed.data.title === 'string' && parsed.data.title.trim()) {
    out.title = parsed.data.title.trim();
  }
  if (typeof parsed.data.greeting === 'string' && parsed.data.greeting.trim()) {
    out.greeting = parsed.data.greeting.trim();
  }
  if (parsed.data.hideBranding === true) {
    out.hideBranding = true;
  }
  return out;
}

function mergeWidgetTheme(
  existing: WebWidgetTheme,
  patch: z.infer<typeof widgetThemeSchema>,
): WebWidgetTheme {
  const next: WebWidgetTheme = { ...existing };
  if (patch.accentColor !== undefined) next.accentColor = patch.accentColor;
  if (patch.appearance !== undefined) next.appearance = patch.appearance;
  if (patch.position !== undefined) next.position = patch.position;
  if (patch.title !== undefined) {
    if (patch.title === null || patch.title === '') delete next.title;
    else next.title = patch.title;
  }
  if (patch.greeting !== undefined) {
    if (patch.greeting === null || patch.greeting === '') delete next.greeting;
    else next.greeting = patch.greeting;
  }
  if (patch.hideBranding !== undefined) {
    if (patch.hideBranding) next.hideBranding = true;
    else delete next.hideBranding;
  }
  return next;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

function asAttachments(raw: unknown): RawAttachmentRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is RawAttachmentRecord => Boolean(v && typeof v === 'object'));
}

function formatCustomerAttachments(
  threadId: number,
  messageId: number,
  raw: unknown,
): CustomerAttachmentDto[] {
  return asAttachments(raw)
    .map((att, idx) => ({ att, idx }))
    .filter(({ att }) => typeof att.storage_key === 'string' && att.storage_key.length > 0)
    .map(({ att, idx }) => ({
      idx,
      filename: typeof att.filename === 'string' ? att.filename : `attachment-${idx}`,
      contentType:
        typeof att.content_type === 'string' ? att.content_type : 'application/octet-stream',
      size: typeof att.size === 'number' && Number.isFinite(att.size) ? att.size : 0,
      url: `/api/widget/threads/${threadId}/messages/${messageId}/attachments/${idx}`,
    }));
}

const DEFAULT_WIDGET_PUBLIC_ORIGIN = 'https://arcops.cc';
const SELF_HOSTED_WIDGET_PUBLIC_ORIGIN = 'http://localhost:8080';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseValidatedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function headerFirstValue(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const first = raw.split(',')[0]?.trim();
    return first ? first : null;
  }
  if (Array.isArray(raw) && typeof raw[0] === 'string') {
    const first = raw[0].split(',')[0]?.trim();
    return first ? first : null;
  }
  return null;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(lower) || lower.endsWith('.localhost');
}

function isValidHostHeader(host: string): boolean {
  return /^[a-zA-Z0-9.\-:[\]]+$/.test(host) && !host.startsWith(':') && !host.endsWith(':');
}

export interface WidgetOriginRequestLike {
  socket?: { encrypted?: boolean };
  headers?: Record<string, unknown>;
}

/**
 * Resolves the canonical public origin for widget embed snippets.
 * Prefers BETTER_AUTH_URL (required HTTPS in cloud production; HTTP allowed in
 * self-hosted and non-production modes), never trusts raw proxy headers in
 * production, never falls back to https://arcops.cc in self-hosted mode, and
 * infers http: for plain-HTTP loopback dev requests when x-forwarded-proto is
 * absent.
 */
export function resolveWidgetPublicOrigin(
  req?: WidgetOriginRequestLike,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const selfHosted = isSelfHostedMode(env);
  const fallbackOrigin = selfHosted
    ? SELF_HOSTED_WIDGET_PUBLIC_ORIGIN
    : DEFAULT_WIDGET_PUBLIC_ORIGIN;

  const configured = env.BETTER_AUTH_URL?.trim();
  if (configured) {
    const parsed = parseValidatedOrigin(configured);
    const allowsHttp = env.NODE_ENV !== 'production' || selfHosted;
    if (parsed && (allowsHttp || parsed.startsWith('https://'))) {
      return parsed;
    }
  }

  if (env.NODE_ENV === 'production') {
    return fallbackOrigin;
  }

  const host = headerFirstValue(req?.headers?.host);
  if (!host || !isValidHostHeader(host)) {
    return fallbackOrigin;
  }

  let hostOnly = '';
  try {
    hostOnly = new URL(`http://${host}`).hostname;
  } catch {
    return fallbackOrigin;
  }

  const forwardedProto = headerFirstValue(req?.headers?.['x-forwarded-proto'])?.toLowerCase();
  const encrypted = req?.socket?.encrypted === true;

  let proto: 'http' | 'https';
  if (forwardedProto === 'http' || forwardedProto === 'https') {
    proto = forwardedProto;
  } else if (encrypted) {
    proto = 'https';
  } else if (isLoopbackHostname(hostOnly)) {
    proto = 'http';
  } else {
    proto = req?.socket ? 'http' : 'https';
  }

  return parseValidatedOrigin(`${proto}://${host}`) ?? fallbackOrigin;
}

export function buildWidgetEmbedSnippet(
  publicKey: string,
  origin = resolveWidgetPublicOrigin(),
  appearance?: WebWidgetTheme['appearance'],
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const themeAttr =
    appearance === 'dark' || appearance === 'light' ? ` data-theme="${appearance}"` : '';
  return `<script defer src="${cleanOrigin}/w.js" data-widget="${publicKey}"${themeAttr}></script>`;
}

export function mapRowToWidgetSecretRecord(
  row: typeof siteWebWidgets.$inferSelect,
): WidgetSecretRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    siteId: row.siteId,
    publicKey: row.publicKey,
    enabled: row.enabled,
    requireVerifiedIdentity: row.requireVerifiedIdentity,
    encryptedSigningSecret: row.encryptedSigningSecret,
    signingSecretCiphertextKeyId: row.signingSecretCiphertextKeyId,
    signingSecretCredentialVersion: row.signingSecretCredentialVersion,
    encryptedPrevSigningSecret: row.encryptedPrevSigningSecret,
    prevSigningSecretCiphertextKeyId: row.prevSigningSecretCiphertextKeyId,
    prevSigningSecretExpiresAt: row.prevSigningSecretExpiresAt,
    maxAttachmentBytes: row.maxAttachmentBytes,
    allowedOriginsJson: asStringArray(row.allowedOriginsJson),
    themeJson: asTheme(row.themeJson) as Record<string, unknown>,
  };
}

export async function getWidgetBySiteId(
  siteId: number,
  db: DBOrTx = systemDb,
): Promise<WidgetSecretRecord | null> {
  const [row] = await db
    .select()
    .from(siteWebWidgets)
    .where(eq(siteWebWidgets.siteId, siteId))
    .limit(1);
  return row ? mapRowToWidgetSecretRecord(row) : null;
}

export async function getWidgetByPublicKey(
  publicKey: string,
  db: DBOrTx = systemDb,
): Promise<{
  widget: WidgetSecretRecord;
  siteName: string;
  siteDomain: string;
  siteAllowedOrigins: string | null;
} | null> {
  if (!isValidWidgetPublicKey(publicKey)) return null;
  const [row] = await db
    .select({
      widget: siteWebWidgets,
      siteName: sites.name,
      siteDomain: sites.domain,
      siteAllowedOrigins: sites.allowedOrigins,
    })
    .from(siteWebWidgets)
    .innerJoin(sites, eq(sites.id, siteWebWidgets.siteId))
    .where(eq(siteWebWidgets.publicKey, publicKey))
    .limit(1);
  if (!row) return null;
  return {
    widget: mapRowToWidgetSecretRecord(row.widget),
    siteName: row.siteName,
    siteDomain: row.siteDomain,
    siteAllowedOrigins: row.siteAllowedOrigins,
  };
}

export async function getWidgetFrameConfigByPublicKey(
  publicKey: string,
  db: DBOrTx = systemDb,
): Promise<WidgetFrameConfig | null> {
  const found = await getWidgetByPublicKey(publicKey, db);
  if (!found) return null;
  const allowedOrigins = resolveWidgetAllowedOrigins({
    widgetAllowedOrigins: found.widget.allowedOriginsJson,
    siteAllowedOrigins: found.siteAllowedOrigins,
    siteDomain: found.siteDomain,
  });
  return {
    publicKey: found.widget.publicKey,
    enabled: found.widget.enabled,
    allowGuest: !found.widget.requireVerifiedIdentity,
    siteName: found.siteName,
    siteDomain: found.siteDomain,
    logoUrl: `/api/widget/logo?pk=${encodeURIComponent(found.widget.publicKey)}`,
    allowedOrigins,
    theme: asTheme(found.widget.themeJson),
    maxAttachmentBytes: found.widget.maxAttachmentBytes,
  };
}

function assertRateLimit(key: string, limit: number, windowMs: number, message: string): void {
  const res = rateLimit(key, { limit, windowMs });
  if (!res.allowed) {
    throw new ApiError({
      code: 'rate_limited',
      httpStatus: 429,
      message,
      detail: { retryAfterMs: res.resetMs },
    });
  }
}

export async function createWidgetSession(
  input: {
    identity: WidgetIdentityInput;
    signature: string;
    clientIp: string;
  },
  deps: { db?: DBOrTx; now?: Date } = {},
): Promise<{ sessionToken: string; expiresAt: string; widget: WidgetPublicInfo }> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();

  assertRateLimit(`widget:session:ip:${input.clientIp}`, 30, 60_000, 'Too many session requests.');

  const identity = normalizeWidgetIdentityInput(input.identity);

  assertRateLimit(
    `widget:session:pk:${identity.publicKey}`,
    600,
    60_000,
    'Widget session rate limit exceeded.',
  );
  assertRateLimit(
    `widget:session:user:${identity.publicKey}:${identity.userId}`,
    10,
    60_000,
    'Too many session requests for this user.',
  );

  const found = await getWidgetByPublicKey(identity.publicKey, db);
  if (!found || !found.widget.enabled) {
    throw new ApiError({
      code: 'widget_not_found',
      httpStatus: 404,
      message: 'Widget not found or disabled.',
    });
  }

  const verified = verifyWidgetIdentitySignature({
    identity,
    signature: input.signature,
    widget: found.widget,
    now,
  });

  const signed = signWidgetSessionToken({
    signingSecret: verified.matchedSecret,
    claims: {
      sid: found.widget.siteId,
      org: found.widget.orgId,
      pk: found.widget.publicKey,
      uid: verified.identity.userId,
      ...(verified.identity.emailLower ? { em: verified.identity.emailLower } : {}),
      ...(verified.identity.name ? { nm: verified.identity.name } : {}),
      ver: verified.matchedVersion,
    },
    now,
  });

  return {
    sessionToken: signed.token,
    expiresAt: signed.expiresAt,
    widget: {
      publicKey: found.widget.publicKey,
      siteName: found.siteName,
      theme: asTheme(found.widget.themeJson),
      maxAttachmentBytes: found.widget.maxAttachmentBytes,
    },
  };
}

export async function createWidgetGuestSession(
  input: {
    publicKey: string;
    guestToken?: string | null;
    originHeader: string | null;
    secFetchSite?: string | null;
    refererHeader?: string | null;
    widgetHostOrigins?: readonly string[];
    clientIp: string;
  },
  deps: {
    db?: DBOrTx;
    now?: Date;
    decryptFn?: Parameters<typeof resolveActiveWidgetSecrets>[2];
    allowLocalhostHttp?: boolean;
  } = {},
): Promise<{
  sessionToken: string;
  expiresAt: string;
  guestToken: string;
  guestId: string;
}> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();

  assertRateLimit(
    `widget:guest:session:burst:${input.clientIp}`,
    60,
    60_000,
    'Too many guest session requests.',
  );

  const publicKey = String(input.publicKey ?? '').trim();
  if (!isValidWidgetPublicKey(publicKey)) {
    throw new ApiError({
      code: 'widget_invalid_public_key',
      httpStatus: 400,
      message: 'Invalid widget public key format.',
    });
  }

  const found = await getWidgetByPublicKey(publicKey, db);
  if (!found) {
    throw new ApiError({
      code: 'widget_not_found',
      httpStatus: 404,
      message: 'Widget not found.',
    });
  }
  if (!found.widget.enabled) {
    throw new ApiError({
      code: 'widget_disabled',
      httpStatus: 403,
      message: 'Web widget is disabled for this site.',
    });
  }
  if (found.widget.requireVerifiedIdentity) {
    throw new ApiError({
      code: 'widget_guest_disabled',
      httpStatus: 403,
      message: 'Guest access is disabled for this widget.',
    });
  }

  const allowedOrigins = resolveWidgetAllowedOrigins({
    widgetAllowedOrigins: found.widget.allowedOriginsJson,
    siteAllowedOrigins: found.siteAllowedOrigins,
    siteDomain: found.siteDomain,
    allowLocalhostHttp: deps.allowLocalhostHttp,
  });

  if (
    !isWidgetGuestOriginAllowed({
      allowedOrigins,
      originHeader: input.originHeader,
      secFetchSite: input.secFetchSite,
      refererHeader: input.refererHeader,
      widgetHostOrigins: input.widgetHostOrigins,
      allowLocalhostHttp: deps.allowLocalhostHttp,
    })
  ) {
    throw new ApiError({
      code: 'widget_origin_forbidden',
      httpStatus: 403,
      message: 'Origin is not allowed for this widget.',
    });
  }

  const { current } = resolveActiveWidgetSecrets(found.widget, now, deps.decryptFn);

  let guestId: string | null = null;
  const candidateToken = typeof input.guestToken === 'string' ? input.guestToken.trim() : '';
  if (candidateToken) {
    const verifiedGuest = verifyWidgetGuestToken({
      token: candidateToken,
      widget: found.widget,
      now,
      decryptFn: deps.decryptFn,
    });
    if (verifiedGuest) {
      guestId = verifiedGuest.guestId;
    }
  }

  if (!guestId) {
    // Strictly rate-limit minting NEW guest identities per clientIp + publicKey.
    assertRateLimit(
      `widget:guest:session:ip:${input.clientIp}:${found.widget.publicKey}`,
      10,
      60 * 60_000,
      'Too many guest sessions created. Please try again later.',
    );
    guestId = generateGuestId();
  }

  const refreshedGuestToken = signWidgetGuestToken({
    signingSecret: current.secret,
    siteId: found.widget.siteId,
    publicKey: found.widget.publicKey,
    guestId,
    now,
  });

  const signedSession = signWidgetSessionToken({
    signingSecret: current.secret,
    claims: {
      sid: found.widget.siteId,
      org: found.widget.orgId,
      pk: found.widget.publicKey,
      uid: guestExternalUserId(guestId),
      guest: true,
      typ: 'guest',
      ver: current.version,
    },
    now,
  });

  return {
    sessionToken: signedSession.token,
    expiresAt: signedSession.expiresAt,
    guestToken: refreshedGuestToken.token,
    guestId,
  };
}

async function getSiteUnreadCount(db: DBOrTx, siteId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.siteId, siteId), eq(inboxThreads.unreadForOps, true)));
  return Number(row?.n ?? 0);
}

async function getSiteName(db: DBOrTx, siteId: number): Promise<string> {
  const [row] = await db
    .select({ name: sites.name })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  return row?.name || 'Support';
}

export async function assertCustomerOwnsWidgetThread(
  ctx: { siteId: number; externalUserId: string; threadId: number },
  db: DBOrTx = systemDb,
): Promise<typeof inboxThreads.$inferSelect> {
  const [thread] = await db
    .select()
    .from(inboxThreads)
    .where(
      and(
        eq(inboxThreads.id, ctx.threadId),
        eq(inboxThreads.siteId, ctx.siteId),
        eq(inboxThreads.channel, 'web_widget'),
        eq(inboxThreads.externalUserId, ctx.externalUserId),
      ),
    )
    .limit(1);
  if (!thread) {
    throw new ApiError({
      code: 'thread_not_found',
      httpStatus: 404,
      message: 'Thread not found.',
    });
  }
  return thread;
}

export async function listCustomerWidgetThreads(
  input: {
    siteId: number;
    externalUserId: string;
    limit?: number;
    cursor?: string;
  },
  db: DBOrTx = systemDb,
): Promise<{ threads: CustomerThreadSummaryDto[]; nextCursor: string | null }> {
  assertRateLimit(
    `widget:list:${input.siteId}:${input.externalUserId}`,
    60,
    60_000,
    'Too many requests.',
  );

  const limit = Math.max(1, Math.min(input.limit ?? 20, 50));
  const conditions = [
    eq(inboxThreads.siteId, input.siteId),
    eq(inboxThreads.channel, 'web_widget'),
    eq(inboxThreads.externalUserId, input.externalUserId),
  ];

  if (input.cursor) {
    const decoded = decodeInboxCursor(input.cursor);
    if (!decoded) {
      throw new ApiError({
        code: 'invalid_cursor',
        httpStatus: 400,
        message: 'Invalid pagination cursor.',
      });
    }
    conditions.push(
      or(
        lt(inboxThreads.lastMessageAt, decoded.lastMessageAt),
        and(eq(inboxThreads.lastMessageAt, decoded.lastMessageAt), lt(inboxThreads.id, decoded.id)),
      )!,
    );
  }

  const rows = await db
    .select()
    .from(inboxThreads)
    .where(and(...conditions))
    .orderBy(desc(inboxThreads.lastMessageAt), desc(inboxThreads.id))
    .limit(limit + 1);

  const pageRows = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = pageRows.at(-1);
  const nextCursor = hasMore && last ? encodeInboxCursor(last.lastMessageAt, last.id) : null;

  const statsMap = new Map<
    number,
    { count: number; latestSnippet: string | null; latestDirection: 'inbound' | 'outbound' | null }
  >();
  if (pageRows.length > 0) {
    const threadIds = pageRows.map((r) => r.id);
    const msgs = await db
      .select({
        threadId: inboxMessages.threadId,
        direction: inboxMessages.direction,
        snippet: inboxMessages.snippet,
        receivedAt: inboxMessages.receivedAt,
        id: inboxMessages.id,
      })
      .from(inboxMessages)
      .where(
        and(
          eq(inboxMessages.siteId, input.siteId),
          inArray(inboxMessages.threadId, threadIds),
          inArray(inboxMessages.direction, ['inbound', 'outbound']),
        ),
      )
      .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id));

    for (const m of msgs) {
      const existing = statsMap.get(m.threadId);
      if (!existing) {
        statsMap.set(m.threadId, {
          count: 1,
          latestSnippet: m.snippet ?? null,
          latestDirection: m.direction === 'outbound' ? 'outbound' : 'inbound',
        });
      } else {
        existing.count += 1;
      }
    }
  }

  return {
    threads: pageRows.map((r) => {
      const st = statsMap.get(r.id);
      return {
        id: r.id,
        subject: r.subject,
        status: r.status,
        lastMessageAt: r.lastMessageAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
        messageCount: st?.count ?? 0,
        latestSnippet: st?.latestSnippet ?? null,
        latestDirection: st?.latestDirection ?? null,
      };
    }),
    nextCursor,
  };
}

export async function getCustomerWidgetThread(
  input: { siteId: number; externalUserId: string; threadId: number },
  db: DBOrTx = systemDb,
): Promise<CustomerThreadDetailDto> {
  const thread = await assertCustomerOwnsWidgetThread(input, db);
  const supportLabel = await getSiteName(db, input.siteId);

  const msgs = await db
    .select({
      id: inboxMessages.id,
      direction: inboxMessages.direction,
      fromName: inboxMessages.fromName,
      bodyText: inboxMessages.bodyText,
      attachmentsJson: inboxMessages.attachmentsJson,
      receivedAt: inboxMessages.receivedAt,
    })
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.threadId, thread.id),
        eq(inboxMessages.siteId, input.siteId),
        inArray(inboxMessages.direction, ['inbound', 'outbound']),
      ),
    )
    .orderBy(asc(inboxMessages.receivedAt), asc(inboxMessages.id));

  return {
    id: thread.id,
    subject: thread.subject,
    status: thread.status,
    lastMessageAt: thread.lastMessageAt.toISOString(),
    createdAt: thread.createdAt.toISOString(),
    messages: msgs.map((m) => ({
      id: m.id,
      direction: m.direction === 'outbound' ? 'outbound' : 'inbound',
      senderLabel: m.direction === 'outbound' ? supportLabel : m.fromName || 'You',
      bodyText: m.bodyText ?? '',
      createdAt: m.receivedAt.toISOString(),
      attachments: formatCustomerAttachments(thread.id, m.id, m.attachmentsJson),
    })),
  };
}

async function cleanupUploadedObjects(
  records: readonly RawAttachmentRecord[],
  deleteFn: typeof deleteObject = deleteObject,
): Promise<void> {
  for (const rec of records) {
    if (!rec.storage_key) continue;
    try {
      await deleteFn(rec.storage_key);
    } catch {
      // Best-effort cleanup; nightly orphan sweep reclaims any remaining keys.
    }
  }
}

async function uploadValidatedAttachmentsBeforeCommit(
  siteId: number,
  attachments: readonly ValidatedWidgetAttachment[],
  putFn: typeof putAttachment = putAttachment,
  deleteFn: typeof deleteObject = deleteObject,
): Promise<RawAttachmentRecord[]> {
  if (attachments.length === 0) return [];
  const uploadGroupId = crypto.randomUUID();
  const uploaded: RawAttachmentRecord[] = [];
  try {
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i]!;
      const storageKey = buildWidgetAttachmentUploadKey(siteId, uploadGroupId, i, att.filename);
      const result = await putFn({
        siteId,
        messageId: 0,
        idx: i,
        filename: att.filename,
        contentType: att.contentType,
        body: att.content,
        keyOverride: storageKey,
      });
      uploaded.push({
        filename: att.filename,
        content_type: att.contentType,
        size: result.size,
        storage_key: result.storageKey,
        disposition: att.contentType.startsWith('image/') ? 'inline' : 'attachment',
      });
    }
    return uploaded;
  } catch (err) {
    await cleanupUploadedObjects(uploaded, deleteFn);
    throw err;
  }
}

export async function createCustomerWidgetThread(
  input: {
    siteId: number;
    widgetId: number;
    publicKey?: string;
    externalUserId: string;
    email: string | null;
    name: string | null;
    subject: string;
    body: string;
    pageUrl?: string;
    clientIp: string;
    isGuest?: boolean;
    attachments: readonly ValidatedWidgetAttachment[];
  },
  deps: {
    db?: DBOrTx;
    putAttachmentFn?: typeof putAttachment;
    deleteObjectFn?: typeof deleteObject;
    publishInboxFn?: typeof publishInboxEvent;
    publishWidgetFn?: typeof publishWidgetEvent;
    enqueueDecisionFn?: typeof maybeEnqueueInboxDecision;
    enqueueDraftFn?: typeof maybeAutoEnqueueDraftReplyJob;
    now?: Date;
  } = {},
): Promise<CustomerThreadDetailDto> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();
  const putFn = deps.putAttachmentFn ?? putAttachment;
  const deleteFn = deps.deleteObjectFn ?? deleteObject;
  const pubInbox = deps.publishInboxFn ?? publishInboxEvent;
  const pubWidget = deps.publishWidgetFn ?? publishWidgetEvent;
  const isGuest = input.isGuest === true;

  let effectiveEmail = input.email;
  if (isGuest) {
    if (input.attachments.length > 0) {
      throw new ApiError({
        code: 'guest_attachments_forbidden',
        httpStatus: 403,
        message: 'Attachments are not allowed for guest messages.',
      });
    }
    const validatedEmail = normalizeAndValidateGuestEmail(input.email);
    if (!validatedEmail) {
      throw new ApiError({
        code: 'invalid_email',
        httpStatus: 400,
        message: 'A valid email address is required.',
      });
    }
    effectiveEmail = validatedEmail;

    assertRateLimit(
      `widget:guest:create:ip:${input.clientIp}:${input.publicKey ?? input.siteId}`,
      5,
      60 * 60_000,
      'Too many tickets created. Please wait before opening another.',
    );
  } else {
    assertRateLimit(
      `widget:create:user:${input.siteId}:${input.externalUserId}`,
      5,
      10 * 60_000,
      'Too many tickets created. Please wait before opening another.',
    );
    assertRateLimit(
      `widget:create:ip:${input.clientIp}`,
      20,
      60 * 60_000,
      'Too many tickets created from this network.',
    );
  }

  // Upload attachments BEFORE opening the DB transaction so failed R2 puts
  // leave zero orphaned DB rows, and DB failures trigger best-effort cleanup.
  const storedAttachments = await uploadValidatedAttachmentsBeforeCommit(
    input.siteId,
    input.attachments,
    putFn,
    deleteFn,
  );

  const conversationKey = `ww:ticket:${crypto.randomUUID()}`;
  const snippet = input.body.slice(0, 500);

  let thread: typeof inboxThreads.$inferSelect;
  let message: typeof inboxMessages.$inferSelect;
  try {
    const committed = await db.transaction(async (tx) => {
      const [insertedThread] = await tx
        .insert(inboxThreads)
        .values({
          siteId: input.siteId,
          channel: 'web_widget',
          visibility: 'private',
          conversationKey,
          externalUserId: input.externalUserId,
          externalSenderHandle: effectiveEmail || input.externalUserId,
          subject: input.subject,
          // Never place unverified guest emails in participantEmailsJson so
          // inbound email heuristics can never merge a victim's email into a guest thread.
          participantEmailsJson: isGuest ? [] : effectiveEmail ? [effectiveEmail] : [],
          status: 'open',
          lastMessageAt: now,
          unreadForOps: true,
          channelContextJson: {
            widget_id: input.widgetId,
            user_email: effectiveEmail,
            user_name: input.name,
            page_url: input.pageUrl ?? null,
            ...(isGuest ? { guest: true, email_verified: false } : {}),
          },
        })
        .returning();

      const [insertedMsg] = await tx
        .insert(inboxMessages)
        .values({
          threadId: insertedThread.id,
          siteId: input.siteId,
          externalId: `ww:${crypto.randomUUID()}`,
          direction: 'inbound',
          fromEmail: effectiveEmail,
          fromName: input.name || effectiveEmail || input.externalUserId,
          senderHandle: effectiveEmail || input.externalUserId,
          toEmailsJson: [],
          ccEmailsJson: [],
          subject: input.subject,
          snippet,
          bodyText: input.body,
          bodyHtml: null,
          attachmentsJson: storedAttachments.length > 0 ? storedAttachments : null,
          channelMetaJson: {
            widget_id: input.widgetId,
            external_user_id: input.externalUserId,
            ...(isGuest ? { guest: true, email_verified: false } : {}),
            ...(input.pageUrl ? { page_url: input.pageUrl } : {}),
          },
          receivedAt: now,
        })
        .returning();

      return { thread: insertedThread, message: insertedMsg };
    });
    thread = committed.thread;
    message = committed.message;
  } catch (err) {
    await cleanupUploadedObjects(storedAttachments, deleteFn);
    throw err;
  }

  const unreadCount = await getSiteUnreadCount(db, input.siteId);
  pubInbox(input.siteId, {
    type: 'thread_new',
    siteId: input.siteId,
    threadId: thread.id,
    unreadCount,
  });
  pubWidget(input.siteId, input.externalUserId, {
    type: 'message_new',
    threadId: thread.id,
    messageId: message.id,
    direction: 'inbound',
    status: thread.status,
  });

  if (deps.enqueueDraftFn !== undefined) {
    await deps.enqueueDraftFn(
      db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
      {
        siteId: input.siteId,
        threadId: thread.id,
        triggerMessageId: message.id,
      },
    );
  } else {
    try {
      await maybeAutoEnqueueDraftReplyJob(
        db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
        { siteId: input.siteId, threadId: thread.id, triggerMessageId: message.id },
      );
    } catch (err) {
      console.error(`[widget] auto-draft enqueue failed site=${input.siteId}:`, err);
    }
  }

  if (deps.enqueueDecisionFn !== undefined) {
    await deps.enqueueDecisionFn(db, {
      siteId: input.siteId,
      threadId: thread.id,
      messageId: message.id,
    });
  } else {
    try {
      await maybeEnqueueInboxDecision(db, {
        siteId: input.siteId,
        threadId: thread.id,
        messageId: message.id,
      });
    } catch (err) {
      console.error(`[widget] decision enqueue failed site=${input.siteId}:`, err);
    }
  }

  return {
    id: thread.id,
    subject: thread.subject,
    status: thread.status,
    lastMessageAt: thread.lastMessageAt.toISOString(),
    createdAt: thread.createdAt.toISOString(),
    messages: [
      {
        id: message.id,
        direction: 'inbound',
        senderLabel: message.fromName || 'You',
        bodyText: message.bodyText ?? '',
        createdAt: message.receivedAt.toISOString(),
        attachments: formatCustomerAttachments(thread.id, message.id, storedAttachments),
      },
    ],
  };
}

/**
 * Customer follow-up reply. Note: route handlers MUST call
 * `assertCustomerOwnsWidgetThread()` BEFORE parsing/uploading attachments so
 * unauthorized callers cannot trigger R2 writes.
 */
export async function replyCustomerWidgetThread(
  input: {
    siteId: number;
    widgetId: number;
    externalUserId: string;
    email: string | null;
    name: string | null;
    threadId: number;
    body: string;
    pageUrl?: string;
    isGuest?: boolean;
    attachments: readonly ValidatedWidgetAttachment[];
  },
  deps: {
    db?: DBOrTx;
    putAttachmentFn?: typeof putAttachment;
    deleteObjectFn?: typeof deleteObject;
    publishInboxFn?: typeof publishInboxEvent;
    publishWidgetFn?: typeof publishWidgetEvent;
    enqueueDecisionFn?: typeof maybeEnqueueInboxDecision;
    enqueueDraftFn?: typeof maybeAutoEnqueueDraftReplyJob;
    now?: Date;
  } = {},
): Promise<CustomerMessageDto> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();
  const putFn = deps.putAttachmentFn ?? putAttachment;
  const deleteFn = deps.deleteObjectFn ?? deleteObject;
  const pubInbox = deps.publishInboxFn ?? publishInboxEvent;
  const pubWidget = deps.publishWidgetFn ?? publishWidgetEvent;
  const isGuest = input.isGuest === true;

  if (isGuest) {
    if (input.attachments.length > 0) {
      throw new ApiError({
        code: 'guest_attachments_forbidden',
        httpStatus: 403,
        message: 'Attachments are not allowed for guest messages.',
      });
    }
    assertRateLimit(
      `widget:guest:reply:${input.siteId}:${input.externalUserId}`,
      20,
      10 * 60_000,
      'Too many messages sent. Please wait a moment.',
    );
  } else {
    assertRateLimit(
      `widget:reply:user:${input.siteId}:${input.externalUserId}`,
      15,
      5 * 60_000,
      'Too many messages sent. Please wait a moment.',
    );
  }

  // Re-verify ownership inside service layer as defense-in-depth BEFORE any R2 upload.
  const thread = await assertCustomerOwnsWidgetThread(
    {
      siteId: input.siteId,
      externalUserId: input.externalUserId,
      threadId: input.threadId,
    },
    db,
  );

  // Upload attachments BEFORE committing the DB transaction.
  const storedAttachments = await uploadValidatedAttachmentsBeforeCommit(
    input.siteId,
    input.attachments,
    putFn,
    deleteFn,
  );

  const effectiveEmail =
    input.email ||
    (isGuest
      ? normalizeAndValidateGuestEmail(thread.channelContextJson?.user_email) ||
        normalizeAndValidateGuestEmail(thread.externalSenderHandle)
      : null);

  const snippet = input.body.slice(0, 500);
  let message: typeof inboxMessages.$inferSelect;
  try {
    message = await db.transaction(async (tx) => {
      const [insertedMsg] = await tx
        .insert(inboxMessages)
        .values({
          threadId: thread.id,
          siteId: input.siteId,
          externalId: `ww:${crypto.randomUUID()}`,
          direction: 'inbound',
          fromEmail: effectiveEmail,
          fromName: input.name || effectiveEmail || input.externalUserId,
          senderHandle: effectiveEmail || input.externalUserId,
          toEmailsJson: [],
          ccEmailsJson: [],
          subject: thread.subject,
          snippet,
          bodyText: input.body,
          bodyHtml: null,
          attachmentsJson: storedAttachments.length > 0 ? storedAttachments : null,
          channelMetaJson: {
            widget_id: input.widgetId,
            external_user_id: input.externalUserId,
            ...(isGuest ? { guest: true, email_verified: false } : {}),
            ...(input.pageUrl ? { page_url: input.pageUrl } : {}),
          },
          receivedAt: now,
        })
        .returning();

      await tx
        .update(inboxThreads)
        .set({
          status: 'open',
          unreadForOps: true,
          snoozedUntil: null,
          lastMessageAt: now,
        })
        .where(eq(inboxThreads.id, thread.id));

      return insertedMsg;
    });
  } catch (err) {
    await cleanupUploadedObjects(storedAttachments, deleteFn);
    throw err;
  }

  const unreadCount = await getSiteUnreadCount(db, input.siteId);
  pubInbox(input.siteId, {
    type: 'thread_updated',
    siteId: input.siteId,
    threadId: thread.id,
    unreadCount,
  });
  pubWidget(input.siteId, input.externalUserId, {
    type: 'message_new',
    threadId: thread.id,
    messageId: message.id,
    direction: 'inbound',
    status: 'open',
  });

  if (deps.enqueueDraftFn !== undefined) {
    await deps.enqueueDraftFn(
      db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
      {
        siteId: input.siteId,
        threadId: thread.id,
        triggerMessageId: message.id,
      },
    );
  } else {
    try {
      await maybeAutoEnqueueDraftReplyJob(
        db as unknown as Parameters<typeof maybeAutoEnqueueDraftReplyJob>[0],
        { siteId: input.siteId, threadId: thread.id, triggerMessageId: message.id },
      );
    } catch (err) {
      console.error(`[widget] auto-draft enqueue failed site=${input.siteId}:`, err);
    }
  }

  if (deps.enqueueDecisionFn !== undefined) {
    await deps.enqueueDecisionFn(db, {
      siteId: input.siteId,
      threadId: thread.id,
      messageId: message.id,
    });
  } else {
    try {
      await maybeEnqueueInboxDecision(db, {
        siteId: input.siteId,
        threadId: thread.id,
        messageId: message.id,
      });
    } catch (err) {
      console.error(`[widget] decision enqueue failed site=${input.siteId}:`, err);
    }
  }

  return {
    id: message.id,
    direction: 'inbound',
    senderLabel: message.fromName || 'You',
    bodyText: message.bodyText ?? '',
    createdAt: message.receivedAt.toISOString(),
    attachments: formatCustomerAttachments(thread.id, message.id, storedAttachments),
  };
}

export async function getCustomerWidgetAttachment(
  input: {
    siteId: number;
    externalUserId: string;
    threadId: number;
    messageId: number;
    idx: number;
  },
  db: DBOrTx = systemDb,
): Promise<{
  storageKey: string;
  filename: string;
  contentType: string;
  size: number;
}> {
  await assertCustomerOwnsWidgetThread(
    {
      siteId: input.siteId,
      externalUserId: input.externalUserId,
      threadId: input.threadId,
    },
    db,
  );

  const [msg] = await db
    .select({
      id: inboxMessages.id,
      attachmentsJson: inboxMessages.attachmentsJson,
    })
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.id, input.messageId),
        eq(inboxMessages.threadId, input.threadId),
        eq(inboxMessages.siteId, input.siteId),
        inArray(inboxMessages.direction, ['inbound', 'outbound']),
      ),
    )
    .limit(1);

  if (!msg) {
    throw new ApiError({
      code: 'attachment_not_found',
      httpStatus: 404,
      message: 'Attachment not found.',
    });
  }

  const list = asAttachments(msg.attachmentsJson);
  const att = list[input.idx];
  if (!att || typeof att.storage_key !== 'string' || !att.storage_key) {
    throw new ApiError({
      code: 'attachment_not_found',
      httpStatus: 404,
      message: 'Attachment not found.',
    });
  }

  return {
    storageKey: att.storage_key,
    filename: typeof att.filename === 'string' ? att.filename : `attachment-${input.idx}`,
    contentType:
      typeof att.content_type === 'string' ? att.content_type : 'application/octet-stream',
    size: typeof att.size === 'number' && Number.isFinite(att.size) ? att.size : 0,
  };
}

export interface WidgetAdminView {
  configured: boolean;
  id: number | null;
  siteId: number;
  publicKey: string | null;
  enabled: boolean;
  requireVerifiedIdentity: boolean;
  allowedOrigins: string[];
  resolvedOrigins: string[];
  theme: WebWidgetTheme;
  maxAttachmentBytes: number;
  secretVersion: number;
  prevSecretExpiresAt: string | null;
  embedSnippet: string | null;
  updatedAt: string | null;
}

export async function getWidgetAdminConfig(
  input: { orgId: string; siteId: number; origin?: string },
  db: DBOrTx = systemDb,
): Promise<WidgetAdminView> {
  const [site] = await db
    .select({
      id: sites.id,
      domain: sites.domain,
      allowedOrigins: sites.allowedOrigins,
    })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) {
    throw new ApiError({ code: 'not_found', httpStatus: 404, message: 'Site not found.' });
  }

  const [row] = await db
    .select()
    .from(siteWebWidgets)
    .where(and(eq(siteWebWidgets.siteId, input.siteId), eq(siteWebWidgets.orgId, input.orgId)))
    .limit(1);

  if (!row) {
    return {
      configured: false,
      id: null,
      siteId: input.siteId,
      publicKey: null,
      enabled: false,
      requireVerifiedIdentity: true,
      allowedOrigins: [],
      resolvedOrigins: resolveWidgetAllowedOrigins({
        siteAllowedOrigins: site.allowedOrigins,
        siteDomain: site.domain,
      }),
      theme: {},
      maxAttachmentBytes: WIDGET_DEFAULT_MAX_ATTACHMENT_BYTES,
      secretVersion: 0,
      prevSecretExpiresAt: null,
      embedSnippet: null,
      updatedAt: null,
    };
  }

  const allowedOrigins = asStringArray(row.allowedOriginsJson);
  const theme = asTheme(row.themeJson);
  return {
    configured: true,
    id: row.id,
    siteId: row.siteId,
    publicKey: row.publicKey,
    enabled: row.enabled,
    requireVerifiedIdentity: row.requireVerifiedIdentity,
    allowedOrigins,
    resolvedOrigins: resolveWidgetAllowedOrigins({
      widgetAllowedOrigins: allowedOrigins,
      siteAllowedOrigins: site.allowedOrigins,
      siteDomain: site.domain,
    }),
    theme,
    maxAttachmentBytes: row.maxAttachmentBytes,
    secretVersion: row.signingSecretCredentialVersion,
    prevSecretExpiresAt: row.prevSigningSecretExpiresAt?.toISOString() ?? null,
    embedSnippet: buildWidgetEmbedSnippet(row.publicKey, input.origin, theme.appearance),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function upsertWidgetAdminConfig(
  input: {
    orgId: string;
    siteId: number;
    data: z.infer<typeof upsertWidgetConfigSchema>;
    origin?: string;
  },
  db: DBOrTx = systemDb,
): Promise<{ widget: WidgetAdminView; signingSecret?: string }> {
  const [site] = await db
    .select({
      id: sites.id,
      domain: sites.domain,
      allowedOrigins: sites.allowedOrigins,
    })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
    .limit(1);
  if (!site) {
    throw new ApiError({ code: 'not_found', httpStatus: 404, message: 'Site not found.' });
  }

  let normalizedOrigins: string[] | undefined;
  if (input.data.allowedOrigins !== undefined) {
    normalizedOrigins = normalizeWidgetOriginList(input.data.allowedOrigins);
    if (
      input.data.allowedOrigins.length > 0 &&
      normalizedOrigins.length !== input.data.allowedOrigins.length
    ) {
      throw new ApiError({
        code: 'invalid_allowed_origins',
        httpStatus: 400,
        message:
          'Allowed origins must be valid https:// origins (no wildcards, paths, or queries).',
      });
    }
  }

  const [existing] = await db
    .select()
    .from(siteWebWidgets)
    .where(and(eq(siteWebWidgets.siteId, input.siteId), eq(siteWebWidgets.orgId, input.orgId)))
    .limit(1);

  const now = new Date();

  if (!existing) {
    const publicKey = generateWidgetPublicKey();
    const plaintextSecret = generateWidgetSigningSecret();
    const encrypted = encryptSlot(plaintextSecret, 1);
    if (!encrypted.ciphertext) {
      throw new ApiError({
        code: 'crypto_encrypt_failed',
        httpStatus: 500,
        message: 'Failed to encrypt widget signing secret.',
      });
    }

    const [created] = await db
      .insert(siteWebWidgets)
      .values({
        orgId: input.orgId,
        siteId: input.siteId,
        publicKey,
        enabled: input.data.enabled ?? false,
        encryptedSigningSecret: encrypted.ciphertext,
        signingSecretCiphertextKeyId: encrypted.ciphertextKeyId,
        signingSecretCredentialVersion: 1,
        allowedOriginsJson: normalizedOrigins ?? [],
        themeJson: input.data.theme ? mergeWidgetTheme({}, input.data.theme) : {},
        requireVerifiedIdentity: input.data.requireVerifiedIdentity ?? true,
        maxAttachmentBytes: input.data.maxAttachmentBytes ?? WIDGET_DEFAULT_MAX_ATTACHMENT_BYTES,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const allowedOrigins = asStringArray(created.allowedOriginsJson);
    const theme = asTheme(created.themeJson);
    return {
      widget: {
        configured: true,
        id: created.id,
        siteId: created.siteId,
        publicKey: created.publicKey,
        enabled: created.enabled,
        requireVerifiedIdentity: created.requireVerifiedIdentity,
        allowedOrigins,
        resolvedOrigins: resolveWidgetAllowedOrigins({
          widgetAllowedOrigins: allowedOrigins,
          siteAllowedOrigins: site.allowedOrigins,
          siteDomain: site.domain,
        }),
        theme,
        maxAttachmentBytes: created.maxAttachmentBytes,
        secretVersion: created.signingSecretCredentialVersion,
        prevSecretExpiresAt: null,
        embedSnippet: buildWidgetEmbedSnippet(created.publicKey, input.origin, theme.appearance),
        updatedAt: created.updatedAt.toISOString(),
      },
      signingSecret: plaintextSecret,
    };
  }

  const [updated] = await db
    .update(siteWebWidgets)
    .set({
      ...(input.data.enabled !== undefined ? { enabled: input.data.enabled } : {}),
      ...(input.data.requireVerifiedIdentity !== undefined
        ? { requireVerifiedIdentity: input.data.requireVerifiedIdentity }
        : {}),
      ...(normalizedOrigins !== undefined ? { allowedOriginsJson: normalizedOrigins } : {}),
      ...(input.data.theme !== undefined
        ? { themeJson: mergeWidgetTheme(asTheme(existing.themeJson), input.data.theme) }
        : {}),
      ...(input.data.maxAttachmentBytes !== undefined
        ? { maxAttachmentBytes: input.data.maxAttachmentBytes }
        : {}),
      updatedAt: now,
    })
    .where(and(eq(siteWebWidgets.id, existing.id), eq(siteWebWidgets.orgId, input.orgId)))
    .returning();

  if (input.data.enabled === false) {
    revokeSiteWidgetStreams(input.siteId);
  } else if (input.data.requireVerifiedIdentity === true) {
    disconnectGuestSubscribers(input.siteId);
  }

  const allowedOrigins = asStringArray(updated.allowedOriginsJson);
  const theme = asTheme(updated.themeJson);
  return {
    widget: {
      configured: true,
      id: updated.id,
      siteId: updated.siteId,
      publicKey: updated.publicKey,
      enabled: updated.enabled,
      requireVerifiedIdentity: updated.requireVerifiedIdentity,
      allowedOrigins,
      resolvedOrigins: resolveWidgetAllowedOrigins({
        widgetAllowedOrigins: allowedOrigins,
        siteAllowedOrigins: site.allowedOrigins,
        siteDomain: site.domain,
      }),
      theme,
      maxAttachmentBytes: updated.maxAttachmentBytes,
      secretVersion: updated.signingSecretCredentialVersion,
      prevSecretExpiresAt: updated.prevSigningSecretExpiresAt?.toISOString() ?? null,
      embedSnippet: buildWidgetEmbedSnippet(updated.publicKey, input.origin, theme.appearance),
      updatedAt: updated.updatedAt.toISOString(),
    },
  };
}

export async function rotateWidgetSigningSecret(
  input: {
    orgId: string;
    siteId: number;
    graceHours: number;
    origin?: string;
    now?: Date;
  },
  db: DBOrTx = systemDb,
): Promise<{ widget: WidgetAdminView; signingSecret: string }> {
  const now = input.now ?? new Date();
  const graceHours = Math.max(0, Math.min(168, Math.floor(input.graceHours)));

  const { site, updated, plaintextSecret, nextVersion } = await db.transaction(async (tx) => {
    const [siteRow] = await tx
      .select({
        id: sites.id,
        domain: sites.domain,
        allowedOrigins: sites.allowedOrigins,
      })
      .from(sites)
      .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
      .limit(1);
    if (!siteRow) {
      throw new ApiError({ code: 'not_found', httpStatus: 404, message: 'Site not found.' });
    }

    // Lock the widget row so concurrent rotations serialize cleanly on Postgres.
    if (typeof tx.execute === 'function') {
      await tx.execute(
        sql`SELECT id FROM site_web_widgets WHERE site_id = ${input.siteId} AND org_id = ${input.orgId} FOR UPDATE`,
      );
    }

    const [existing] = await tx
      .select()
      .from(siteWebWidgets)
      .where(and(eq(siteWebWidgets.siteId, input.siteId), eq(siteWebWidgets.orgId, input.orgId)))
      .limit(1);
    if (!existing) {
      throw new ApiError({
        code: 'widget_not_configured',
        httpStatus: 404,
        message: 'Web widget is not configured for this site.',
      });
    }

    const computedNextVersion = existing.signingSecretCredentialVersion + 1;
    const generatedSecret = generateWidgetSigningSecret();
    const encrypted = encryptSlot(generatedSecret, computedNextVersion);
    if (!encrypted.ciphertext) {
      throw new ApiError({
        code: 'crypto_encrypt_failed',
        httpStatus: 500,
        message: 'Failed to encrypt widget signing secret.',
      });
    }

    const prevExpiresAt =
      graceHours > 0 ? new Date(now.getTime() + graceHours * 60 * 60 * 1000) : null;

    // Optimistic version predicate prevents lost updates / key resurrection even
    // if a caller executes against a non-locking adapter.
    const [updatedRow] = await tx
      .update(siteWebWidgets)
      .set({
        encryptedSigningSecret: encrypted.ciphertext,
        signingSecretCiphertextKeyId: encrypted.ciphertextKeyId,
        signingSecretCredentialVersion: computedNextVersion,
        encryptedPrevSigningSecret: graceHours > 0 ? existing.encryptedSigningSecret : null,
        prevSigningSecretCiphertextKeyId:
          graceHours > 0 ? existing.signingSecretCiphertextKeyId : null,
        prevSigningSecretExpiresAt: prevExpiresAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(siteWebWidgets.id, existing.id),
          eq(siteWebWidgets.orgId, input.orgId),
          eq(
            siteWebWidgets.signingSecretCredentialVersion,
            existing.signingSecretCredentialVersion,
          ),
        ),
      )
      .returning();

    if (!updatedRow) {
      throw new ApiError({
        code: 'widget_rotation_conflict',
        httpStatus: 409,
        message: 'Signing secret was rotated concurrently. Please retry.',
      });
    }

    return {
      site: siteRow,
      updated: updatedRow,
      plaintextSecret: generatedSecret,
      nextVersion: computedNextVersion,
    };
  });

  // Immediately revoke active SSE streams using older credential versions and
  // clamp grace-period streams so they terminate at prevSigningSecretExpiresAt.
  revokeSiteWidgetStreams(input.siteId, {
    minVersion: graceHours > 0 ? nextVersion - 1 : nextVersion,
    ...(graceHours > 0 && updated.prevSigningSecretExpiresAt
      ? {
          graceVersion: nextVersion - 1,
          graceExpiresAtMs: updated.prevSigningSecretExpiresAt.getTime(),
        }
      : {}),
  });

  const allowedOrigins = asStringArray(updated.allowedOriginsJson);
  const theme = asTheme(updated.themeJson);
  return {
    widget: {
      configured: true,
      id: updated.id,
      siteId: updated.siteId,
      publicKey: updated.publicKey,
      enabled: updated.enabled,
      requireVerifiedIdentity: updated.requireVerifiedIdentity,
      allowedOrigins,
      resolvedOrigins: resolveWidgetAllowedOrigins({
        widgetAllowedOrigins: allowedOrigins,
        siteAllowedOrigins: site.allowedOrigins,
        siteDomain: site.domain,
      }),
      theme,
      maxAttachmentBytes: updated.maxAttachmentBytes,
      secretVersion: updated.signingSecretCredentialVersion,
      prevSecretExpiresAt: updated.prevSigningSecretExpiresAt?.toISOString() ?? null,
      embedSnippet: buildWidgetEmbedSnippet(updated.publicKey, input.origin, theme.appearance),
      updatedAt: updated.updatedAt.toISOString(),
    },
    signingSecret: plaintextSecret,
  };
}
