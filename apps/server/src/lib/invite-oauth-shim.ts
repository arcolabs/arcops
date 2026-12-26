// INV-1 passwordless signup shim.
//
// better-auth-invitation-only@1.0.0 supplies invitation management and
// validation, but Arcops signs users in through Email OTP and Google. The
// plugin does not gate Email OTP, and its OAuth path is broken on Better Auth
// 1.6.23 (test-pinned in src/lib/auth.invite-only.pg.test.ts):
//   F1 — its after-hook resolves the user via ctx.context.newUser ??
//        ctx.context.returned?.user; BA 1.6.23 sets neither on the OAuth
//        callback (the handler ends with throw c.redirect()), so the hook
//        silently no-ops: the invitation is never consumed and
//        onInvitationUsed never fires (single-use codes reusable via OAuth,
//        OAuth signups land org-less).
//   F2 — its /callback/* before-hook cannot tell sign-in from sign-up, so
//        returning OAuth users are blocked with 403 INVITE_REQUIRED.
//
// The plugin is therefore mounted with protectedPaths.oauthCallbacks = false
// and THIS shim owns both passwordless signup legs:
//
//   Email OTP send: returning emails pass. A new email must present a valid
//   ba-invite-code cookie whose optional email binding matches.
//
//   user.create.after marks a brand-new user created by /sign-in/email-otp or
//   /callback/* and captures its email + invite cookie. The top-level
//   after-hook resolves the signup identity and enforces:
//     - pre-existing account (no mark, no fresh user row)   → pass
//     - NEW account, no code              → rollback + 403 INVITE_REQUIRED
//     - NEW account, code not consumable  → rollback + 403 INVALID_INVITE
//     - NEW account, code consumable      → consume + provision org (idempotent).
//   Ordering caveat (#166): on /callback/* the db hook fires before the
//   after-hook (mark path). On /sign-in/email-otp it fires AFTER, so the
//   after-hook cannot rely on the mark there; it falls back to the email-keyed
//   invite reservation recorded by the send gate, gated on the session user's
//   row being created within the mark TTL. Both paths converge on the same
//   atomic consumption below.
//
// Consumption is ATOMIC (orchestrator hard requirement #1) — one UPDATE with
// the validity window and the remaining-uses guard in the WHERE clause, so
// concurrent redeems cannot overspend a multi-use code (the plugin's own
// read-modify-write race is NOT inherited on this path):
//
//   UPDATE invitation SET use_count = use_count + 1, ...
//   WHERE code_hash = ? AND revoked_at IS NULL AND expires_at > now()
//     AND use_count < max_uses
//   RETURNING ...
//
// Rollback deletes the just-created user row; FK cascade removes its session
// and account rows, which also kills the session cookie already issued on the
// response (we additionally strip Set-Cookie from the 403). The 403 bodies
// carry the same error codes the plugin uses so the login page handles both
// paths identically.

import { createHash } from 'node:crypto';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import type { BetterAuthOptions } from 'better-auth';
import { sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import { provisionOrgForInvitation } from '@/lib/invite-provisioning';

const OAUTH_CALLBACK_PREFIX = '/callback/';
const OTP_SEND_PATH = '/email-otp/send-verification-otp';
const OTP_SIGN_IN_PATH = '/sign-in/email-otp';
// Must stay in sync with the plugin's default cookieName (we do not override
// it in the plugin mount).
const INVITE_COOKIE_NAME = 'ba-invite-code';
// Marks are created and consumed within the same request; the TTL only bounds
// leaks from requests that die between user creation and the after-hook.
const MARK_TTL_MS = 5 * 60 * 1000;

// Email-keyed invite reservation recorded by the send gate. It exists because
// on /sign-in/email-otp the user.create.after DATABASE hook fires AFTER the
// top-level after-hook (2026-09-07 incident #166: the after-hook saw
// mark=undefined on every email-OTP signup and silently passed, so invite
// codes were never consumed and orgs never provisioned on that path). The
// send gate validates the code for the email, so consumption can be keyed by
// email even before the user row is known to the after-hook.
interface InviteReservation {
  code: string;
  email: string;
  at: number;
}
const inviteReservations = new Map<string, InviteReservation>();

function gateEnabled(): boolean {
  return process.env.INVITE_ONLY === '1';
}

interface SignupMark {
  code: string | null;
  email: string;
  markedAt: number;
}

const freshSignups = new Map<string, SignupMark>();

function sweepMarks(): void {
  const now = Date.now();
  for (const [userId, mark] of freshSignups) {
    if (now - mark.markedAt > MARK_TTL_MS) freshSignups.delete(userId);
  }
  for (const [email, res] of inviteReservations) {
    if (now - res.at > MARK_TTL_MS) inviteReservations.delete(email);
  }
}

// Same extraction semantics as the plugin's parseInviteCodeFromCookie.
function parseInviteCookie(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  const re = new RegExp(`(?:^|;\\s*)${INVITE_COOKIE_NAME}=([^;]+)`);
  const raw = cookieHeader.match(re)?.[1]?.trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// databaseHooks.user.create.after marks brand-new users born on either
// passwordless path. Password-based signup is disabled in the auth config.
export const inviteOAuthShimDatabaseHooks: BetterAuthOptions['databaseHooks'] = {
  user: {
    create: {
      after: async (user, ctx) => {
        if (!gateEnabled()) return;
        const path = ctx?.path;
        if (path !== OTP_SIGN_IN_PATH && !path?.startsWith(OAUTH_CALLBACK_PREFIX)) return;
        sweepMarks();
        freshSignups.set(user.id, {
          code: parseInviteCookie(ctx?.headers?.get('cookie')),
          email: user.email,
          markedAt: Date.now(),
        });
      },
    },
  },
};

// Atomically consume one use of the invitation identified by `code`. Returns
// the consumed row (id + metadata feed org provisioning), or null when the
// code is unknown / expired / revoked / exhausted — including the concurrent
// overspend race, which the use_count < max_uses guard rejects under the row
// lock instead of losing updates.
async function consumeInviteAtomically(
  code: string,
  userId: string,
  email: string,
): Promise<{ id: string; metadata: string | null } | null> {
  const codeHash = createHash('sha256').update(code).digest('hex');
  const rows = (await systemDb.execute(sql`
    UPDATE invitation
    SET use_count = use_count + 1,
        used_by = CASE WHEN use_count + 1 >= max_uses THEN ${userId} ELSE used_by END,
        used_at = CASE WHEN use_count + 1 >= max_uses THEN now() ELSE used_at END
    WHERE code_hash = ${codeHash}
      AND revoked_at IS NULL
      AND expires_at > now()
      AND use_count < max_uses
      AND (email IS NULL OR lower(email) = lower(${email}))
    RETURNING id, metadata
  `)) as unknown as { id: string; metadata: string | null }[];
  return rows[0] ?? null;
}

// A gated-out signup must leave NO trace: deleting the user cascades to
// its session (killing the cookie we just issued) and its account row.
async function rollbackSignup(userId: string): Promise<void> {
  await systemDb.execute(sql`DELETE FROM "user" WHERE id = ${userId}`);
}

async function hasPendingOrganizationInvitation(email: string): Promise<boolean> {
  const rows = (await systemDb.execute(sql`
    SELECT id
    FROM invitation
    WHERE organization_id IS NOT NULL
      AND lower(email) = lower(${email})
      AND status = 'pending'
      AND expires_at > now()
    LIMIT 1
  `)) as unknown as { id: string }[];
  return rows.length > 0;
}

// Reject the signup with the SAME error body the plugin produces on the email
// path ({ code, message }, 403) so F3-R's login page handles both paths
// identically. We MUST NOT throw an APIError here: dispatch keeps the
// endpoint's original status for after-hook responses (302 for the OAuth
// redirect) and better-call prefers that init status over the APIError's
// statusCode, so a thrown FORBIDDEN would go out as a 302. A Response
// instance, by contrast, is returned as-is with its own status. The
// just-issued session cookie is stripped from the accumulated response
// headers; the session row is already gone via the rollback cascade.
function forbid(
  ctx: { context: { returned?: unknown; responseHeaders?: Headers } },
  code: 'INVITE_REQUIRED' | 'INVALID_INVITE',
  message: string,
): void {
  ctx.context.responseHeaders?.delete('set-cookie');
  ctx.context.returned = new Response(JSON.stringify({ code, message }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  });
}

// Top-level BA `hooks.after` takes a single middleware (the {matcher,handler}
// array shape is plugin-only), so the /callback/* path match happens inline.
export const inviteSignupBeforeMiddleware = createAuthMiddleware(async (ctx) => {
  if (!gateEnabled() || ctx.path !== OTP_SEND_PATH || ctx.body?.type !== 'sign-in') return;
  const email = typeof ctx.body.email === 'string' ? ctx.body.email.trim().toLowerCase() : '';
  if (!email) return;

  const existing = (await systemDb.execute(sql`
    SELECT id FROM "user" WHERE lower(email) = lower(${email}) LIMIT 1
  `)) as unknown as { id: string }[];
  if (existing.length > 0) return;
  if (await hasPendingOrganizationInvitation(email)) return;

  const code = parseInviteCookie(ctx.headers?.get('cookie'));
  if (!code) {
    throw new APIError('FORBIDDEN', {
      code: 'INVITE_REQUIRED',
      message: 'Invitation code required',
    });
  }

  const codeHash = createHash('sha256').update(code).digest('hex');
  const rows = (await systemDb.execute(sql`
    SELECT email, revoked_at, expires_at, max_uses, use_count
    FROM invitation
    WHERE code_hash = ${codeHash}
    LIMIT 1
  `)) as unknown as {
    email: string | null;
    revoked_at: Date | null;
    expires_at: Date;
    max_uses: number;
    use_count: number;
  }[];
  const invitation = rows[0];
  if (!invitation) {
    throw new APIError('FORBIDDEN', { code: 'INVALID_INVITE', message: 'Invalid invitation code' });
  }
  if (invitation.revoked_at) {
    throw new APIError('FORBIDDEN', {
      code: 'INVALID_INVITE',
      message: 'Invitation has been revoked',
    });
  }
  if (new Date(invitation.expires_at).getTime() <= Date.now()) {
    throw new APIError('FORBIDDEN', { code: 'INVITE_EXPIRED', message: 'Invitation has expired' });
  }
  if (invitation.use_count >= invitation.max_uses) {
    throw new APIError('FORBIDDEN', {
      code: 'INVITE_EXHAUSTED',
      message: 'Invitation has been used up',
    });
  }
  if (invitation.email && invitation.email.toLowerCase() !== email) {
    throw new APIError('FORBIDDEN', {
      code: 'EMAIL_MISMATCH',
      message: 'Invitation is bound to a different email',
    });
  }
  // The code is valid for this email right now. Reserve it so the sign-in
  // after-hook can consume it even when the user.create db hook has not fired
  // yet (the OTP-path ordering bug, #166).
  inviteReservations.set(email, { code, email, at: Date.now() });
});

export const inviteOAuthShimAfterMiddleware = createAuthMiddleware(async (ctx) => {
  if (!gateEnabled()) return;
  if (ctx.path !== OTP_SIGN_IN_PATH && !ctx.path?.startsWith(OAUTH_CALLBACK_PREFIX)) return;
  const userId = ctx.context.newSession?.user?.id;
  if (!userId) return; // callback failed before issuing a session
  sweepMarks();
  let mark = freshSignups.get(userId);
  if (!mark) {
    // Fast path absent. On the OTP path this is now expected (the db hook
    // fires after us, #166): resolve the invite from the email reservation
    // recorded by the send gate, but only for a user row created moments ago
    // - a pre-existing account signing in must never consume a reservation.
    if (ctx.path === OTP_SIGN_IN_PATH) {
      const email = String(ctx.context.newSession?.user?.email ?? '')
        .trim()
        .toLowerCase();
      const res = email ? inviteReservations.get(email) : undefined;
      if (res) {
        const [row] = (await systemDb.execute(sql`
          SELECT created_at FROM "user" WHERE id = ${userId}
        `)) as unknown as { created_at: Date }[];
        const bornRecently =
          !!row && Date.now() - new Date(row.created_at).getTime() <= MARK_TTL_MS;
        if (bornRecently) {
          mark = { code: res.code, email, markedAt: res.at };
          inviteReservations.delete(email);
        }
      }
    }
    if (!mark) return; // pre-existing account signing in — the gate only applies to new accounts
  }
  freshSignups.delete(userId);

  if (!mark.code) {
    if (await hasPendingOrganizationInvitation(mark.email)) return;
    await rollbackSignup(userId);
    forbid(ctx, 'INVITE_REQUIRED', 'Invitation code required');
    return;
  }
  const consumed = await consumeInviteAtomically(mark.code, userId, mark.email);
  if (!consumed) {
    await rollbackSignup(userId);
    forbid(ctx, 'INVALID_INVITE', 'Invalid or expired invitation code');
    return;
  }
  // F1 fix: onInvitationUsed semantics for the OAuth path. Idempotent per
  // invitation (advisory lock + provisioning marker in invite-provisioning).
  // Mirrors the plugin's email-path behavior of swallowing provisioning
  // errors (user + consumption stand; ops repairs the org) — logged loudly.
  try {
    await provisionOrgForInvitation({ invitation: consumed, user: { id: userId } });
  } catch (err) {
    console.error('[invite-oauth-shim] org provisioning failed', {
      userId,
      invitationId: consumed.id,
      err,
    });
  }
});
