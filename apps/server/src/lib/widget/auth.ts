import crypto from 'node:crypto';
import { decryptSlot } from '@/lib/crypto';
import { ApiError } from '@/lib/api-error';

export const WIDGET_SESSION_PREFIX = 'wws1';
export const WIDGET_GUEST_TOKEN_PREFIX = 'g1';
export const WIDGET_GUEST_UID_PREFIX = 'guest:';
export const WIDGET_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12h
export const WIDGET_GUEST_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30d
export const WIDGET_SIGNATURE_MAX_SKEW_SECONDS = 300; // ±5 min
const WIDGET_SESSION_KEY_DOMAIN = 'arcops:widget-session:v1';
const WIDGET_GUEST_KEY_DOMAIN = 'arcops:widget-guest:v1';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const GUEST_ID_RE = /^[0-9a-f]{32}$/;
const GUEST_UID_RE = /^guest:[0-9a-f]{32}$/;
const TS_RE = /^\d{10,12}$/;
const PUBLIC_KEY_RE = /^ww_[0-9a-f]{24}$/;
const SIMPLE_EMAIL_RE = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]{2,}$/;

export interface WidgetIdentityInput {
  publicKey: string;
  ts: string | number;
  userId: string;
  email?: string | null;
  name?: string | null;
}

export interface NormalizedWidgetIdentity {
  publicKey: string;
  tsSec: number;
  tsRaw: string;
  userId: string;
  emailLower: string;
  name: string;
}

export interface WidgetSessionClaims {
  v: 1;
  sid: number;
  org: string;
  pk: string;
  uid: string;
  em?: string;
  nm?: string;
  guest?: true;
  typ?: 'guest' | 'verified';
  ver: number;
  iat: number;
  exp: number;
}

export interface WidgetSecretRecord {
  id: number;
  orgId: string;
  siteId: number;
  publicKey: string;
  enabled: boolean;
  requireVerifiedIdentity: boolean;
  encryptedSigningSecret: string;
  signingSecretCiphertextKeyId: string | null;
  signingSecretCredentialVersion: number;
  encryptedPrevSigningSecret: string | null;
  prevSigningSecretCiphertextKeyId: string | null;
  prevSigningSecretExpiresAt: Date | null;
  maxAttachmentBytes: number;
  allowedOriginsJson: string[] | null;
  themeJson: Record<string, unknown> | null;
}

export function generateGuestId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function guestExternalUserId(guestId: string): string {
  return `${WIDGET_GUEST_UID_PREFIX}${guestId}`;
}

export function isGuestExternalUserId(uid: string | null | undefined): boolean {
  return typeof uid === 'string' && uid.startsWith(WIDGET_GUEST_UID_PREFIX);
}

export function normalizeAndValidateGuestEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 254) return null;
  const at = normalized.indexOf('@');
  if (at <= 0 || at !== normalized.lastIndexOf('@')) return null;
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (local.length > 64 || domain.length > 253) return null;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return null;
  if (!SIMPLE_EMAIL_RE.test(normalized)) return null;
  return normalized;
}

export function generateWidgetPublicKey(): string {
  return `ww_${crypto.randomBytes(12).toString('hex')}`;
}

export function generateWidgetSigningSecret(): string {
  return `whsec_ww_${crypto.randomBytes(32).toString('base64url')}`;
}

export function isValidWidgetPublicKey(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && PUBLIC_KEY_RE.test(raw);
}

function assertCleanField(value: string, label: string, maxLen: number): string {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new ApiError({
      code: 'widget_invalid_identity_field',
      httpStatus: 400,
      message: `${label} contains invalid control characters.`,
    });
  }
  if (value.length > maxLen) {
    throw new ApiError({
      code: 'widget_invalid_identity_field',
      httpStatus: 400,
      message: `${label} exceeds maximum length (${maxLen}).`,
    });
  }
  return value;
}

export function normalizeWidgetIdentityInput(input: WidgetIdentityInput): NormalizedWidgetIdentity {
  const rawPublicKey = assertCleanField(String(input.publicKey ?? ''), 'publicKey', 64);
  const publicKey = rawPublicKey.trim();
  if (!isValidWidgetPublicKey(publicKey)) {
    throw new ApiError({
      code: 'widget_invalid_public_key',
      httpStatus: 400,
      message: 'Invalid widget public key format.',
    });
  }

  const rawTs = assertCleanField(String(input.ts ?? ''), 'ts', 16);
  const tsRaw = rawTs.trim();
  if (!TS_RE.test(tsRaw)) {
    throw new ApiError({
      code: 'widget_invalid_timestamp',
      httpStatus: 400,
      message: 'ts must be Unix epoch seconds (10-12 digits).',
    });
  }
  const tsSec = Number(tsRaw);

  const rawUserId = assertCleanField(String(input.userId ?? ''), 'userId', 128);
  const userId = rawUserId.trim();
  if (!userId) {
    throw new ApiError({
      code: 'widget_invalid_identity_field',
      httpStatus: 400,
      message: 'userId is required.',
    });
  }
  if (isGuestExternalUserId(userId)) {
    throw new ApiError({
      code: 'widget_invalid_identity_field',
      httpStatus: 400,
      message: 'userId cannot use the reserved guest: prefix.',
    });
  }

  const rawEmail = assertCleanField(String(input.email ?? ''), 'email', 254);
  const emailLower = rawEmail.trim().toLowerCase();
  const rawName = assertCleanField(String(input.name ?? ''), 'name', 120);
  const name = rawName.trim();

  return { publicKey, tsSec, tsRaw, userId, emailLower, name };
}

export function buildWidgetCanonicalPayload(id: NormalizedWidgetIdentity): string {
  return `v1\n${id.publicKey}\n${id.tsRaw}\n${id.userId}\n${id.emailLower}\n${id.name}`;
}

export function computeWidgetIdentitySignature(
  signingSecret: string,
  id: NormalizedWidgetIdentity,
): string {
  const canonical = buildWidgetCanonicalPayload(id);
  return crypto.createHmac('sha256', signingSecret).update(canonical, 'utf8').digest('hex');
}

function timingSafeHexEqual(expectedHex: string, providedHex: string): boolean {
  if (!HEX_64_RE.test(expectedHex) || !HEX_64_RE.test(providedHex)) return false;
  const a = Buffer.from(expectedHex, 'hex');
  const b = Buffer.from(providedHex, 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

export function deriveWidgetSessionKey(signingSecret: string): Buffer {
  return crypto
    .createHmac('sha256', signingSecret)
    .update(WIDGET_SESSION_KEY_DOMAIN, 'utf8')
    .digest();
}

export function deriveWidgetGuestKey(signingSecret: string): Buffer {
  return crypto
    .createHmac('sha256', signingSecret)
    .update(WIDGET_GUEST_KEY_DOMAIN, 'utf8')
    .digest();
}

function buildGuestTokenCanonicalPayload(input: {
  siteId: number;
  publicKey: string;
  guestId: string;
  expSec: number;
}): string {
  return `${WIDGET_GUEST_TOKEN_PREFIX}\n${input.siteId}\n${input.publicKey}\n${input.guestId}\n${input.expSec}`;
}

export function signWidgetGuestToken(input: {
  signingSecret: string;
  siteId: number;
  publicKey: string;
  guestId: string;
  now?: Date;
  ttlSeconds?: number;
}): { token: string; guestId: string; expiresAt: string } {
  if (!GUEST_ID_RE.test(input.guestId)) {
    throw new ApiError({
      code: 'widget_invalid_guest_id',
      httpStatus: 400,
      message: 'Invalid guest identifier.',
    });
  }
  const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const ttl = input.ttlSeconds ?? WIDGET_GUEST_TOKEN_TTL_SECONDS;
  const expSec = nowSec + ttl;
  const key = deriveWidgetGuestKey(input.signingSecret);
  const canonical = buildGuestTokenCanonicalPayload({
    siteId: input.siteId,
    publicKey: input.publicKey,
    guestId: input.guestId,
    expSec,
  });
  const macB64 = crypto
    .createHmac('sha256', key)
    .update(canonical, 'utf8')
    .digest()
    .toString('base64url');
  return {
    token: `${WIDGET_GUEST_TOKEN_PREFIX}.${input.guestId}.${expSec}.${macB64}`,
    guestId: input.guestId,
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

function verifyGuestTokenMac(canonical: string, macB64: string, signingSecret: string): boolean {
  const key = deriveWidgetGuestKey(signingSecret);
  const expected = crypto.createHmac('sha256', key).update(canonical, 'utf8').digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(macB64, 'base64url');
  } catch {
    return false;
  }
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

/**
 * Verify a stateless `g1.<guestId>.<exp>.<mac>` guest token against the
 * site's current signing secret (or previous secret inside the rotation grace
 * window). Returns null on malformed, expired, wrong-site, or tampered tokens.
 */
export function verifyWidgetGuestToken(input: {
  token: string;
  widget: Pick<
    WidgetSecretRecord,
    | 'siteId'
    | 'publicKey'
    | 'encryptedSigningSecret'
    | 'signingSecretCiphertextKeyId'
    | 'signingSecretCredentialVersion'
    | 'encryptedPrevSigningSecret'
    | 'prevSigningSecretCiphertextKeyId'
    | 'prevSigningSecretExpiresAt'
  >;
  now?: Date;
  decryptFn?: typeof decryptSlot;
}): { guestId: string; expSec: number; matchedCurrent: boolean } | null {
  if (typeof input.token !== 'string') return null;
  const parts = input.token.split('.');
  if (parts.length !== 4 || parts[0] !== WIDGET_GUEST_TOKEN_PREFIX) return null;
  const [, guestId, expRaw, macB64] = parts;
  if (!guestId || !GUEST_ID_RE.test(guestId)) return null;
  if (!expRaw || !TS_RE.test(expRaw)) return null;
  if (!macB64 || !/^[A-Za-z0-9_-]+$/.test(macB64)) return null;

  const expSec = Number(expRaw);
  if (!Number.isSafeInteger(expSec)) return null;
  const now = input.now ?? new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  if (expSec <= nowSec) return null;

  const { current, prev } = resolveActiveWidgetSecrets(input.widget, now, input.decryptFn);
  const canonical = buildGuestTokenCanonicalPayload({
    siteId: input.widget.siteId,
    publicKey: input.widget.publicKey,
    guestId,
    expSec,
  });

  if (verifyGuestTokenMac(canonical, macB64, current.secret)) {
    return { guestId, expSec, matchedCurrent: true };
  }
  if (prev && verifyGuestTokenMac(canonical, macB64, prev.secret)) {
    return { guestId, expSec, matchedCurrent: false };
  }
  return null;
}

export interface DecryptedSecretCandidate {
  secret: string;
  version: number;
}

export function resolveActiveWidgetSecrets(
  widget: Pick<
    WidgetSecretRecord,
    | 'encryptedSigningSecret'
    | 'signingSecretCiphertextKeyId'
    | 'signingSecretCredentialVersion'
    | 'encryptedPrevSigningSecret'
    | 'prevSigningSecretCiphertextKeyId'
    | 'prevSigningSecretExpiresAt'
  >,
  now: Date = new Date(),
  decryptFn: typeof decryptSlot = decryptSlot,
): { current: DecryptedSecretCandidate; prev: DecryptedSecretCandidate | null } {
  const currentDec = decryptFn(widget.encryptedSigningSecret, widget.signingSecretCiphertextKeyId);
  if (!currentDec.ok) {
    throw new ApiError({
      code: 'widget_secret_unavailable',
      httpStatus: 503,
      message: 'Widget signing secret could not be decrypted.',
    });
  }

  let prev: DecryptedSecretCandidate | null = null;
  if (
    widget.encryptedPrevSigningSecret &&
    widget.prevSigningSecretExpiresAt &&
    now.getTime() < widget.prevSigningSecretExpiresAt.getTime() &&
    widget.signingSecretCredentialVersion > 1
  ) {
    const prevDec = decryptFn(
      widget.encryptedPrevSigningSecret,
      widget.prevSigningSecretCiphertextKeyId,
    );
    if (prevDec.ok) {
      prev = {
        secret: prevDec.value,
        version: widget.signingSecretCredentialVersion - 1,
      };
    }
  }

  return {
    current: { secret: currentDec.value, version: widget.signingSecretCredentialVersion },
    prev,
  };
}

export function verifyWidgetIdentitySignature(input: {
  identity: WidgetIdentityInput | NormalizedWidgetIdentity;
  signature: string;
  widget: Pick<
    WidgetSecretRecord,
    | 'publicKey'
    | 'enabled'
    | 'encryptedSigningSecret'
    | 'signingSecretCiphertextKeyId'
    | 'signingSecretCredentialVersion'
    | 'encryptedPrevSigningSecret'
    | 'prevSigningSecretCiphertextKeyId'
    | 'prevSigningSecretExpiresAt'
  >;
  now?: Date;
  decryptFn?: typeof decryptSlot;
}): {
  ok: true;
  identity: NormalizedWidgetIdentity;
  matchedSecret: string;
  matchedVersion: number;
} {
  const now = input.now ?? new Date();
  if (!input.widget.enabled) {
    throw new ApiError({
      code: 'widget_disabled',
      httpStatus: 403,
      message: 'Web widget is disabled for this site.',
    });
  }

  const identity =
    'tsRaw' in input.identity ? input.identity : normalizeWidgetIdentityInput(input.identity);
  if (identity.publicKey !== input.widget.publicKey) {
    throw new ApiError({
      code: 'widget_signature_invalid',
      httpStatus: 401,
      message: 'Invalid widget signature.',
    });
  }

  const nowSec = Math.floor(now.getTime() / 1000);
  if (Math.abs(nowSec - identity.tsSec) > WIDGET_SIGNATURE_MAX_SKEW_SECONDS) {
    throw new ApiError({
      code: 'widget_signature_expired',
      httpStatus: 401,
      message: 'Widget identity signature has expired.',
    });
  }

  const providedSig = String(input.signature ?? '')
    .trim()
    .toLowerCase();
  if (!HEX_64_RE.test(providedSig)) {
    throw new ApiError({
      code: 'widget_signature_invalid',
      httpStatus: 401,
      message: 'Invalid widget signature.',
    });
  }

  const { current, prev } = resolveActiveWidgetSecrets(input.widget, now, input.decryptFn);

  const currentExpected = computeWidgetIdentitySignature(current.secret, identity);
  if (timingSafeHexEqual(currentExpected, providedSig)) {
    return {
      ok: true,
      identity,
      matchedSecret: current.secret,
      matchedVersion: current.version,
    };
  }

  if (prev) {
    const prevExpected = computeWidgetIdentitySignature(prev.secret, identity);
    if (timingSafeHexEqual(prevExpected, providedSig)) {
      return {
        ok: true,
        identity,
        matchedSecret: prev.secret,
        matchedVersion: prev.version,
      };
    }
  }

  throw new ApiError({
    code: 'widget_signature_invalid',
    httpStatus: 401,
    message: 'Invalid widget signature.',
  });
}

export function signWidgetSessionToken(input: {
  signingSecret: string;
  claims: Omit<WidgetSessionClaims, 'v' | 'iat' | 'exp'>;
  now?: Date;
  ttlSeconds?: number;
}): { token: string; claims: WidgetSessionClaims; expiresAt: string } {
  const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const ttl = input.ttlSeconds ?? WIDGET_SESSION_TTL_SECONDS;
  const fullClaims: WidgetSessionClaims = {
    v: 1,
    sid: input.claims.sid,
    org: input.claims.org,
    pk: input.claims.pk,
    uid: input.claims.uid,
    ...(input.claims.em ? { em: input.claims.em } : {}),
    ...(input.claims.nm ? { nm: input.claims.nm } : {}),
    ...(input.claims.guest ? { guest: true as const } : {}),
    ...(input.claims.typ ? { typ: input.claims.typ } : {}),
    ver: input.claims.ver,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const payloadB64 = Buffer.from(JSON.stringify(fullClaims), 'utf8').toString('base64url');
  const key = deriveWidgetSessionKey(input.signingSecret);
  const sigB64 = crypto
    .createHmac('sha256', key)
    .update(payloadB64, 'utf8')
    .digest()
    .toString('base64url');
  return {
    token: `${WIDGET_SESSION_PREFIX}.${payloadB64}.${sigB64}`,
    claims: fullClaims,
    expiresAt: new Date(fullClaims.exp * 1000).toISOString(),
  };
}

export function parseWidgetSessionTokenUnverified(
  token: string,
): { payloadB64: string; sigB64: string; claims: WidgetSessionClaims } | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== WIDGET_SESSION_PREFIX) return null;
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const c = parsed as Partial<WidgetSessionClaims>;
  if (
    c.v !== 1 ||
    typeof c.sid !== 'number' ||
    !Number.isInteger(c.sid) ||
    c.sid <= 0 ||
    typeof c.org !== 'string' ||
    !c.org ||
    typeof c.pk !== 'string' ||
    !isValidWidgetPublicKey(c.pk) ||
    typeof c.uid !== 'string' ||
    !c.uid ||
    c.uid.length > 128 ||
    typeof c.ver !== 'number' ||
    !Number.isInteger(c.ver) ||
    c.ver < 1 ||
    typeof c.iat !== 'number' ||
    !Number.isFinite(c.iat) ||
    typeof c.exp !== 'number' ||
    !Number.isFinite(c.exp)
  ) {
    return null;
  }
  if (c.em !== undefined && (typeof c.em !== 'string' || c.em.length > 254)) return null;
  if (c.nm !== undefined && (typeof c.nm !== 'string' || c.nm.length > 120)) return null;
  if (c.guest !== undefined && c.guest !== true) return null;
  if (c.typ !== undefined && c.typ !== 'guest' && c.typ !== 'verified') return null;

  const isGuestClaim = c.guest === true || c.typ === 'guest';
  if (isGuestClaim) {
    if (c.typ === 'verified') return null;
    if (!GUEST_UID_RE.test(c.uid)) return null;
  } else if (isGuestExternalUserId(c.uid)) {
    // Verified session tokens can never occupy the reserved guest: namespace.
    return null;
  }

  return { payloadB64, sigB64, claims: c as WidgetSessionClaims };
}

function verifyTokenSigWithSecret(
  payloadB64: string,
  sigB64: string,
  signingSecret: string,
): boolean {
  const key = deriveWidgetSessionKey(signingSecret);
  const expected = crypto.createHmac('sha256', key).update(payloadB64, 'utf8').digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(sigB64, 'base64url');
  } catch {
    return false;
  }
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

/**
 * Full verification against the live site_web_widgets record:
 *   - widget.enabled MUST be true
 *   - claims.sid / claims.org / claims.pk MUST match the widget row
 *   - token must not be expired
 *   - claims.ver MUST match currentVersion OR (currentVersion - 1 while now < prev_signing_secret_expires_at)
 *   - HMAC signature MUST verify with the derived key for that exact version
 */
export function verifyWidgetSessionAgainstWidget(input: {
  token: string;
  widget: Pick<
    WidgetSecretRecord,
    | 'siteId'
    | 'orgId'
    | 'publicKey'
    | 'enabled'
    | 'encryptedSigningSecret'
    | 'signingSecretCiphertextKeyId'
    | 'signingSecretCredentialVersion'
    | 'encryptedPrevSigningSecret'
    | 'prevSigningSecretCiphertextKeyId'
    | 'prevSigningSecretExpiresAt'
  > & { requireVerifiedIdentity?: boolean };
  now?: Date;
  decryptFn?: typeof decryptSlot;
}): WidgetSessionClaims {
  const now = input.now ?? new Date();
  const parsed = parseWidgetSessionTokenUnverified(input.token);
  if (!parsed) {
    throw new ApiError({
      code: 'widget_session_invalid',
      httpStatus: 401,
      message: 'Invalid widget session token.',
    });
  }
  const { payloadB64, sigB64, claims } = parsed;

  if (!input.widget.enabled) {
    throw new ApiError({
      code: 'widget_disabled',
      httpStatus: 401,
      message: 'Widget is disabled.',
    });
  }

  if (
    (claims.guest === true || claims.typ === 'guest') &&
    input.widget.requireVerifiedIdentity === true
  ) {
    throw new ApiError({
      code: 'widget_guest_disabled',
      httpStatus: 403,
      message: 'Guest access is disabled for this widget.',
    });
  }

  if (
    claims.sid !== input.widget.siteId ||
    claims.org !== input.widget.orgId ||
    claims.pk !== input.widget.publicKey
  ) {
    throw new ApiError({
      code: 'widget_session_invalid',
      httpStatus: 401,
      message: 'Widget session does not match site.',
    });
  }

  const nowSec = Math.floor(now.getTime() / 1000);
  if (claims.exp <= nowSec) {
    throw new ApiError({
      code: 'widget_session_expired',
      httpStatus: 401,
      message: 'Widget session has expired.',
    });
  }

  const { current, prev } = resolveActiveWidgetSecrets(input.widget, now, input.decryptFn);

  if (claims.ver === current.version) {
    if (verifyTokenSigWithSecret(payloadB64, sigB64, current.secret)) {
      return claims;
    }
  } else if (prev && claims.ver === prev.version) {
    if (verifyTokenSigWithSecret(payloadB64, sigB64, prev.secret)) {
      return claims;
    }
  } else {
    throw new ApiError({
      code: 'widget_session_revoked',
      httpStatus: 401,
      message: 'Widget session has been revoked.',
    });
  }

  throw new ApiError({
    code: 'widget_session_invalid',
    httpStatus: 401,
    message: 'Invalid widget session token.',
  });
}

/**
 * Strictly extract Bearer token from Authorization header ONLY.
 * Cookies and query parameters are intentionally ignored (eliminates CSRF
 * and prevents token leakage in logs/referrers).
 */
export function extractWidgetBearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;
  const token = match[1]?.trim();
  return token ? token : null;
}

export interface WidgetSessionContext {
  claims: WidgetSessionClaims;
  siteId: number;
  orgId: string;
  publicKey: string;
  externalUserId: string;
  email: string | null;
  name: string | null;
  isGuest: boolean;
  widget: WidgetSecretRecord;
}

export type WidgetWidgetLookup = (siteId: number) => Promise<WidgetSecretRecord | null>;

/**
 * Authenticate a widget API request using `Authorization: Bearer wws1...`
 * exclusively, validating widget enabled state, secret version/grace, and
 * HMAC signature on EVERY request.
 */
export async function authenticateWidgetRequest(
  request: Request,
  lookupWidgetBySiteId: WidgetWidgetLookup,
  opts: { now?: Date; decryptFn?: typeof decryptSlot } = {},
): Promise<WidgetSessionContext> {
  const token = extractWidgetBearerToken(request);
  if (!token) {
    throw new ApiError({
      code: 'widget_unauthorized',
      httpStatus: 401,
      message: 'Missing Authorization Bearer token.',
    });
  }

  const parsed = parseWidgetSessionTokenUnverified(token);
  if (!parsed) {
    throw new ApiError({
      code: 'widget_session_invalid',
      httpStatus: 401,
      message: 'Invalid widget session token.',
    });
  }

  const widget = await lookupWidgetBySiteId(parsed.claims.sid);
  if (!widget) {
    throw new ApiError({
      code: 'widget_session_invalid',
      httpStatus: 401,
      message: 'Widget not found.',
    });
  }

  const claims = verifyWidgetSessionAgainstWidget({
    token,
    widget,
    now: opts.now,
    decryptFn: opts.decryptFn,
  });

  return {
    claims,
    siteId: claims.sid,
    orgId: claims.org,
    publicKey: claims.pk,
    externalUserId: claims.uid,
    email: claims.em ?? null,
    name: claims.nm ?? null,
    isGuest: claims.guest === true || claims.typ === 'guest',
    widget,
  };
}

export function widgetErrorResponse(err: unknown): Response {
  if (err instanceof ApiError) {
    return Response.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.detail ? { detail: err.detail } : {}),
        },
      },
      {
        status: err.httpStatus,
        headers: { 'Cache-Control': 'private, no-store' },
      },
    );
  }
  console.error('[widget] unhandled error:', err);
  return Response.json(
    { error: { code: 'internal_error', message: 'Internal server error.' } },
    { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
  );
}

/**
 * Convenience wrapper for TanStack Start widget API routes.
 */
export async function withWidgetSession(
  request: Request,
  lookupWidgetBySiteId: WidgetWidgetLookup,
  handler: (ctx: WidgetSessionContext) => Promise<Response>,
): Promise<Response> {
  try {
    const ctx = await authenticateWidgetRequest(request, lookupWidgetBySiteId);
    return await handler(ctx);
  } catch (err) {
    return widgetErrorResponse(err);
  }
}
