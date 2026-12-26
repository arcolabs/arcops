import crypto from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import { emailOauthSessions } from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import type { EmailProviderName } from './contracts';
import { EmailIntegrationError, normalizeEmailReturnTo } from './contracts';
import { emailAppBaseUrl } from './base-url';
import { oauthGrantPurposeForStatus } from '@/lib/integration-control-plane/grant-lifecycle';
import type { IntegrationGrantStatus } from '@/lib/integration-control-plane/contracts';

const SESSION_TTL_MS = 10 * 60 * 1_000;

type RequestLike = {
  url?: string;
  socket?: { encrypted?: boolean };
  headers?: Record<string, unknown>;
};

export type EmailOAuthStart = {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  cookie: string;
};

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function cookieName(provider: EmailProviderName): string {
  return `arcops_email_oauth_${provider}`;
}

function requestIsSecure(req: RequestLike): boolean {
  const forwarded = String(req.headers?.['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return (
    process.env.NODE_ENV === 'production' || forwarded === 'https' || Boolean(req.socket?.encrypted)
  );
}

export function emailOAuthRedirectUri(req: RequestLike, provider: EmailProviderName): string {
  return `${emailAppBaseUrl(req)}/api/email/oauth/${provider}/callback`;
}

export function buildEmailOAuthCookie(
  provider: EmailProviderName,
  state: string | null,
  req: RequestLike,
): string {
  return [
    `${cookieName(provider)}=${state ?? ''}`,
    'HttpOnly',
    'Path=/api/email/oauth',
    `Max-Age=${state == null ? 0 : Math.floor(SESSION_TTL_MS / 1_000)}`,
    'SameSite=Lax',
    ...(requestIsSecure(req) ? ['Secure'] : []),
  ].join('; ');
}

export function readEmailOAuthCookie(
  provider: EmailProviderName,
  rawCookie: unknown,
): string | null {
  if (typeof rawCookie !== 'string') return null;
  const prefix = `${cookieName(provider)}=`;
  const part = rawCookie
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix));
  return part ? part.slice(prefix.length) : null;
}

export async function createEmailOAuthSession(input: {
  provider: EmailProviderName;
  orgId: string;
  userId: string;
  returnTo: string;
  connectionUid?: string | null;
  req: RequestLike;
}): Promise<EmailOAuthStart> {
  const returnTo = normalizeEmailReturnTo(input.returnTo);
  const targetConnectionUid =
    typeof input.connectionUid === 'string' && input.connectionUid.trim()
      ? input.connectionUid.trim()
      : null;
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const encryptedVerifier = encrypt(verifier);
  if (!encryptedVerifier) {
    throw new EmailIntegrationError(
      'oauth_state_encrypt_failed',
      'OAuth state could not be created.',
      500,
    );
  }
  const redirectUri = emailOAuthRedirectUri(input.req, input.provider);
  await systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${`email-oauth-start:${input.orgId}:${input.provider}`})
      )
    `);
    await tx
      .update(emailOauthSessions)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(emailOauthSessions.orgId, input.orgId),
          eq(emailOauthSessions.provider, input.provider),
          isNull(emailOauthSessions.consumedAt),
        ),
      );
    let authorizationVersion = 1;
    if (targetConnectionUid) {
      const [connection] = (await tx.execute(sql`
        SELECT status, authorization_version
        FROM email_provider_connections
        WHERE org_id = ${input.orgId}
          AND provider = ${input.provider}
          AND connection_uid = ${targetConnectionUid}
        LIMIT 1
        FOR UPDATE
      `)) as unknown as Array<{ status: string; authorization_version: number }>;
      if (!connection) {
        throw new EmailIntegrationError(
          'connection_not_found',
          'Provider connection was not found.',
          404,
        );
      }
      if (!oauthGrantPurposeForStatus(connection.status as IntegrationGrantStatus)) {
        throw new EmailIntegrationError(
          'connection_disconnect_required',
          'The current provider grant cannot start a new authorization.',
          409,
        );
      }
      authorizationVersion = connection.authorization_version;
    }
    await tx.insert(emailOauthSessions).values({
      stateHash: sha256(state),
      provider: input.provider,
      orgId: input.orgId,
      userId: input.userId,
      targetConnectionUid,
      encryptedCodeVerifier: encryptedVerifier,
      ciphertextKeyId: currentCiphertextKeyId(),
      authorizationVersion,
      redirectUri,
      returnTo,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    });
  });
  return {
    state,
    codeChallenge,
    redirectUri,
    cookie: buildEmailOAuthCookie(input.provider, state, input.req),
  };
}

export async function consumeEmailOAuthSession(input: {
  provider: EmailProviderName;
  rawState: unknown;
  cookieState: string | null;
  orgId: string;
  userId: string;
  redirectUri: string;
}): Promise<{
  codeVerifier: string;
  returnTo: string;
  authorizationVersion: number;
  targetConnectionUid: string | null;
}> {
  if (
    typeof input.rawState !== 'string' ||
    !input.rawState ||
    input.rawState !== input.cookieState
  ) {
    throw new EmailIntegrationError(
      'oauth_state_invalid',
      'OAuth state is invalid or missing.',
      400,
    );
  }
  const stateHash = sha256(input.rawState);
  return systemDb.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(emailOauthSessions)
      .where(
        and(
          eq(emailOauthSessions.stateHash, stateHash),
          eq(emailOauthSessions.provider, input.provider),
          eq(emailOauthSessions.orgId, input.orgId),
          eq(emailOauthSessions.userId, input.userId),
          eq(emailOauthSessions.redirectUri, input.redirectUri),
          isNull(emailOauthSessions.consumedAt),
          gt(emailOauthSessions.expiresAt, new Date()),
        ),
      )
      .for('update')
      .limit(1);
    if (!session) {
      throw new EmailIntegrationError(
        'oauth_state_expired',
        'OAuth state expired or was already used.',
        400,
      );
    }
    const [consumed] = await tx
      .update(emailOauthSessions)
      .set({ consumedAt: new Date() })
      .where(
        and(eq(emailOauthSessions.stateHash, stateHash), isNull(emailOauthSessions.consumedAt)),
      )
      .returning({ stateHash: emailOauthSessions.stateHash });
    if (!consumed) {
      throw new EmailIntegrationError('oauth_state_replayed', 'OAuth state was already used.', 409);
    }
    const codeVerifier = decrypt(session.encryptedCodeVerifier, session.ciphertextKeyId);
    if (!codeVerifier) {
      throw new EmailIntegrationError(
        'oauth_state_decrypt_failed',
        'OAuth state could not be decrypted.',
        500,
      );
    }
    return {
      codeVerifier,
      returnTo: session.returnTo,
      authorizationVersion: session.authorizationVersion,
      targetConnectionUid: session.targetConnectionUid ?? null,
    };
  });
}
