import { describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import {
  authenticateWidgetRequest,
  buildWidgetCanonicalPayload,
  computeWidgetIdentitySignature,
  extractWidgetBearerToken,
  generateGuestId,
  generateWidgetPublicKey,
  generateWidgetSigningSecret,
  guestExternalUserId,
  normalizeAndValidateGuestEmail,
  normalizeWidgetIdentityInput,
  parseWidgetSessionTokenUnverified,
  signWidgetGuestToken,
  signWidgetSessionToken,
  verifyWidgetGuestToken,
  verifyWidgetIdentitySignature,
  verifyWidgetSessionAgainstWidget,
  type WidgetSecretRecord,
} from './auth';

function makeWidget(overrides: Partial<WidgetSecretRecord> = {}): {
  widget: WidgetSecretRecord;
  secret: string;
  prevSecret: string;
  decryptMap: Record<string, string>;
} {
  const secret = overrides.encryptedSigningSecret ?? generateWidgetSigningSecret();
  const prevSecret = overrides.encryptedPrevSigningSecret ?? generateWidgetSigningSecret();
  const decryptMap: Record<string, string> = {
    'enc-curr': secret,
    'enc-prev': prevSecret,
  };
  const widget: WidgetSecretRecord = {
    id: 10,
    orgId: 'org-1',
    siteId: 42,
    publicKey: overrides.publicKey ?? generateWidgetPublicKey(),
    enabled: overrides.enabled ?? true,
    requireVerifiedIdentity: overrides.requireVerifiedIdentity ?? true,
    encryptedSigningSecret: overrides.encryptedSigningSecret ?? 'enc-curr',
    signingSecretCiphertextKeyId: 'k1',
    signingSecretCredentialVersion: overrides.signingSecretCredentialVersion ?? 2,
    encryptedPrevSigningSecret:
      'encryptedPrevSigningSecret' in overrides
        ? (overrides.encryptedPrevSigningSecret ?? null)
        : 'enc-prev',
    prevSigningSecretCiphertextKeyId: 'k1',
    prevSigningSecretExpiresAt:
      'prevSigningSecretExpiresAt' in overrides
        ? (overrides.prevSigningSecretExpiresAt ?? null)
        : new Date(Date.now() + 60 * 60 * 1000),
    maxAttachmentBytes: 10 * 1024 * 1024,
    allowedOriginsJson: ['https://example.com'],
    themeJson: {},
  };
  return { widget, secret, prevSecret, decryptMap };
}

function fakeDecrypt(map: Record<string, string>) {
  return (payload: string | null | undefined) =>
    payload && map[payload]
      ? { ok: true as const, value: map[payload], keyId: 'k1' }
      : { ok: false as const, code: 'crypto_decrypt_failed' as const };
}

describe('widget auth & HMAC verification', () => {
  test('canonicalizes and verifies valid HMAC-SHA256 identity payload', () => {
    const { widget, secret, decryptMap } = makeWidget();
    const now = new Date('2026-12-28T10:00:00Z');
    const ts = Math.floor(now.getTime() / 1000);

    const normalized = normalizeWidgetIdentityInput({
      publicKey: widget.publicKey,
      ts,
      userId: '  user_123  ',
      email: '  Alice@Example.COM ',
      name: ' Alice ',
    });
    expect(buildWidgetCanonicalPayload(normalized)).toBe(
      `v1\n${widget.publicKey}\n${ts}\nuser_123\nalice@example.com\nAlice`,
    );

    const expected = crypto
      .createHmac('sha256', secret)
      .update(buildWidgetCanonicalPayload(normalized), 'utf8')
      .digest('hex');

    const verified = verifyWidgetIdentitySignature({
      identity: normalized,
      signature: expected,
      widget,
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(verified.ok).toBe(true);
    expect(verified.matchedVersion).toBe(2);
    expect(verified.identity.emailLower).toBe('alice@example.com');
  });

  test('rejects control characters and newlines in identity fields', () => {
    const pk = generateWidgetPublicKey();
    const ts = Math.floor(Date.now() / 1000);
    expect(() => normalizeWidgetIdentityInput({ publicKey: pk, ts, userId: 'u1\nadmin' })).toThrow(
      /control characters/i,
    );
    expect(() =>
      normalizeWidgetIdentityInput({ publicKey: pk, ts, userId: 'u1', email: 'a@b.com\r' }),
    ).toThrow(/control characters/i);
    expect(() =>
      normalizeWidgetIdentityInput({ publicKey: pk, ts, userId: 'u1', name: 'x\0y' }),
    ).toThrow(/control characters/i);
  });

  test('enforces ±300s replay window', () => {
    const { widget, secret, decryptMap } = makeWidget();
    const now = new Date('2026-12-28T10:00:00Z');
    const expiredTs = Math.floor(now.getTime() / 1000) - 301;
    const identity = normalizeWidgetIdentityInput({
      publicKey: widget.publicKey,
      ts: expiredTs,
      userId: 'u1',
    });
    const sig = computeWidgetIdentitySignature(secret, identity);
    expect(() =>
      verifyWidgetIdentitySignature({
        identity,
        signature: sig,
        widget,
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/expired/i);

    const futureTs = Math.floor(now.getTime() / 1000) + 301;
    const futureId = normalizeWidgetIdentityInput({
      publicKey: widget.publicKey,
      ts: futureTs,
      userId: 'u1',
    });
    const futureSig = computeWidgetIdentitySignature(secret, futureId);
    expect(() =>
      verifyWidgetIdentitySignature({
        identity: futureId,
        signature: futureSig,
        widget,
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/expired/i);
  });

  test('accepts previous secret during rotation grace and rejects after expiry', () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const { widget, prevSecret, decryptMap } = makeWidget({
      signingSecretCredentialVersion: 3,
      prevSigningSecretExpiresAt: new Date(now.getTime() + 60_000),
    });

    const ts = Math.floor(now.getTime() / 1000);
    const id = normalizeWidgetIdentityInput({ publicKey: widget.publicKey, ts, userId: 'u9' });
    const prevSig = computeWidgetIdentitySignature(prevSecret, id);

    const ok = verifyWidgetIdentitySignature({
      identity: id,
      signature: prevSig,
      widget,
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(ok.matchedVersion).toBe(2);

    // After grace expires, previous secret is rejected immediately.
    const expiredWidget = {
      ...widget,
      prevSigningSecretExpiresAt: new Date(now.getTime() - 1_000),
    };
    expect(() =>
      verifyWidgetIdentitySignature({
        identity: id,
        signature: prevSig,
        widget: expiredWidget,
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/Invalid widget signature/i);
  });

  test('session token verifies on matching version and revokes immediately on disabled or graceHours=0', () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const { widget, secret, prevSecret, decryptMap } = makeWidget({
      signingSecretCredentialVersion: 2,
      prevSigningSecretExpiresAt: new Date(now.getTime() + 3600_000),
    });

    const prevToken = signWidgetSessionToken({
      signingSecret: prevSecret,
      claims: {
        sid: widget.siteId,
        org: widget.orgId,
        pk: widget.publicKey,
        uid: 'user_prev',
        ver: 1,
      },
      now,
    });

    // Valid during grace period.
    const claims = verifyWidgetSessionAgainstWidget({
      token: prevToken.token,
      widget,
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(claims.uid).toBe('user_prev');
    expect(claims.ver).toBe(1);

    // Immediately revoked when graceHours = 0 (no prev secret).
    expect(() =>
      verifyWidgetSessionAgainstWidget({
        token: prevToken.token,
        widget: { ...widget, encryptedPrevSigningSecret: null, prevSigningSecretExpiresAt: null },
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/revoked/i);

    // Current-version token revoked immediately when widget is disabled.
    const currToken = signWidgetSessionToken({
      signingSecret: secret,
      claims: {
        sid: widget.siteId,
        org: widget.orgId,
        pk: widget.publicKey,
        uid: 'user_curr',
        ver: 2,
      },
      now,
    });
    expect(() =>
      verifyWidgetSessionAgainstWidget({
        token: currToken.token,
        widget: { ...widget, enabled: false },
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/disabled/i);

    // Cross-site or tampered token fails.
    const otherWidget = { ...widget, siteId: 999 };
    expect(() =>
      verifyWidgetSessionAgainstWidget({
        token: currToken.token,
        widget: otherWidget,
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/does not match/i);

    const parts = currToken.token.split('.');
    const sigPart = parts[2]!;
    const flippedFirst = sigPart[0] === 'A' ? 'B' : 'A';
    const tampered = `${parts[0]}.${parts[1]}.${flippedFirst}${sigPart.slice(1)}`;
    expect(() =>
      verifyWidgetSessionAgainstWidget({
        token: tampered,
        widget,
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/Invalid/i);
  });

  test('strictly requires Authorization Bearer header and ignores cookies/query strings', async () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const { widget, secret, decryptMap } = makeWidget();
    const { token } = signWidgetSessionToken({
      signingSecret: secret,
      claims: {
        sid: widget.siteId,
        org: widget.orgId,
        pk: widget.publicKey,
        uid: 'u1',
        ver: widget.signingSecretCredentialVersion,
      },
      now,
    });

    const cookieReq = new Request('https://arcops.cc/api/widget/threads', {
      headers: { Cookie: `arcops_ww_sid=${token}` },
    });
    expect(extractWidgetBearerToken(cookieReq)).toBeNull();
    await expect(
      authenticateWidgetRequest(cookieReq, async () => widget, {
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).rejects.toThrow(/Missing Authorization Bearer token/i);

    const queryReq = new Request(`https://arcops.cc/api/widget/threads?token=${token}`);
    expect(extractWidgetBearerToken(queryReq)).toBeNull();

    const bearerReq = new Request('https://arcops.cc/api/widget/threads', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const ctx = await authenticateWidgetRequest(bearerReq, async () => widget, {
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(ctx.siteId).toBe(widget.siteId);
    expect(ctx.externalUserId).toBe('u1');
    expect(ctx.isGuest).toBe(false);
  });

  test('guest tokens mint, verify, rotate, and reject tamper/expiry/wrong-site', () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const { widget, secret, prevSecret, decryptMap } = makeWidget({
      requireVerifiedIdentity: false,
      signingSecretCredentialVersion: 2,
      prevSigningSecretExpiresAt: new Date(now.getTime() + 60_000),
    });
    const guestId = generateGuestId();
    const minted = signWidgetGuestToken({
      signingSecret: secret,
      siteId: widget.siteId,
      publicKey: widget.publicKey,
      guestId,
      now,
      ttlSeconds: 3600,
    });
    expect(minted.token.startsWith(`g1.${guestId}.`)).toBe(true);

    // Valid on current secret.
    const verified = verifyWidgetGuestToken({
      token: minted.token,
      widget,
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(verified?.guestId).toBe(guestId);
    expect(verified?.matchedCurrent).toBe(true);

    // Valid on previous secret during rotation grace window.
    const prevMinted = signWidgetGuestToken({
      signingSecret: prevSecret,
      siteId: widget.siteId,
      publicKey: widget.publicKey,
      guestId,
      now,
      ttlSeconds: 3600,
    });
    const verifiedPrev = verifyWidgetGuestToken({
      token: prevMinted.token,
      widget,
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(verifiedPrev?.guestId).toBe(guestId);
    expect(verifiedPrev?.matchedCurrent).toBe(false);

    // Expired token returns null.
    expect(
      verifyWidgetGuestToken({
        token: minted.token,
        widget,
        now: new Date(now.getTime() + 3601_000),
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toBeNull();

    // Tampered token returns null.
    const parts = minted.token.split('.');
    const mac = parts[3]!;
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${mac[0] === 'a' ? 'b' : 'a'}${mac.slice(1)}`;
    expect(
      verifyWidgetGuestToken({
        token: tampered,
        widget,
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toBeNull();

    // Wrong site or wrong public key returns null.
    expect(
      verifyWidgetGuestToken({
        token: minted.token,
        widget: { ...widget, siteId: widget.siteId + 1 },
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toBeNull();
    expect(
      verifyWidgetGuestToken({
        token: minted.token,
        widget: { ...widget, publicKey: generateWidgetPublicKey() },
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toBeNull();
  });

  test('guest namespace is strictly isolated from verified identities', () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const { widget, secret, decryptMap } = makeWidget({ requireVerifiedIdentity: false });
    const ts = Math.floor(now.getTime() / 1000);
    const guestId = generateGuestId();
    const guestUid = guestExternalUserId(guestId);

    // Verified identity cannot claim reserved guest: prefix.
    expect(() =>
      normalizeWidgetIdentityInput({ publicKey: widget.publicKey, ts, userId: guestUid }),
    ).toThrow(/reserved guest: prefix/i);

    // Verified session token carrying guest: uid is rejected by parser.
    const badVerified = signWidgetSessionToken({
      signingSecret: secret,
      claims: {
        sid: widget.siteId,
        org: widget.orgId,
        pk: widget.publicKey,
        uid: guestUid,
        ver: widget.signingSecretCredentialVersion,
      },
      now,
    });
    expect(parseWidgetSessionTokenUnverified(badVerified.token)).toBeNull();

    // Valid guest session verifies when requireVerifiedIdentity=false, fails 403 when true.
    const guestSession = signWidgetSessionToken({
      signingSecret: secret,
      claims: {
        sid: widget.siteId,
        org: widget.orgId,
        pk: widget.publicKey,
        uid: guestUid,
        guest: true,
        typ: 'guest',
        ver: widget.signingSecretCredentialVersion,
      },
      now,
    });
    const okClaims = verifyWidgetSessionAgainstWidget({
      token: guestSession.token,
      widget,
      now,
      decryptFn: fakeDecrypt(decryptMap),
    });
    expect(okClaims.guest).toBe(true);
    expect(okClaims.uid).toBe(guestUid);

    expect(() =>
      verifyWidgetSessionAgainstWidget({
        token: guestSession.token,
        widget: { ...widget, requireVerifiedIdentity: true },
        now,
        decryptFn: fakeDecrypt(decryptMap),
      }),
    ).toThrow(/Guest access is disabled/i);
  });

  test('normalizeAndValidateGuestEmail lowercases valid emails and rejects invalid inputs', () => {
    expect(normalizeAndValidateGuestEmail('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeAndValidateGuestEmail('')).toBeNull();
    expect(normalizeAndValidateGuestEmail('not-an-email')).toBeNull();
    expect(normalizeAndValidateGuestEmail('bad@domain')).toBeNull();
    expect(normalizeAndValidateGuestEmail('a@b..com')).toBeNull();
    expect(normalizeAndValidateGuestEmail('a@b.com\r\nBcc:evil@x.com')).toBeNull();
    expect(normalizeAndValidateGuestEmail(`${'a'.repeat(250)}@b.com`)).toBeNull();
  });
});
