import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sourceRoot = resolve(import.meta.dir, '..');

// oxfmt owns line layout and re-wraps JSX; assert against whitespace-collapsed
// source so a reformat never breaks these invariants (repo ruling 2026-09-02).
function source(relativePath: string): string {
  return readFileSync(resolve(sourceRoot, relativePath), 'utf8').replace(/\s+/g, ' ');
}

// KEH-178 invite-gate error copy. The login page must surface the *specific*
// reason an invitation code fails (expired / exhausted / revoked / unknown /
// email-bound) instead of the generic "Something went wrong. Try again.".
//
// The authoritative verdict is the /email-otp/send-verification-otp before-hook
// (src/lib/invite-oauth-shim.ts), which returns a 403 body of { code, message }.
// The /invite-only/validate pre-flight only returns { valid, expiresAt? } and
// cannot characterize why a code is invalid, so it must NOT be treated as an
// authoritative gate that blocks submission before the informative send-hook
// can run. These tests pin that wiring on src/routes/login.tsx.

describe('login invite-error copy contract', () => {
  const login = source('routes/login.tsx');

  it('keeps the full KEH-178 invite error-copy map (errorCopy maps gate codes to friendly strings)', () => {
    // All five keys + their friendly strings. The three beta-lifecycle keys
    // (INVALID_INVITE / INVITE_EXPIRED / INVITE_EXHAUSTED) were unreachable
    // before the validate pre-flight guard stopped blocking submission.
    expect(login).toContain("INVITE_REQUIRED: 'An invitation code is required for new accounts.'");
    expect(login).toContain("INVALID_INVITE: 'That invitation code is not valid.'");
    expect(login).toContain("INVITE_EXPIRED: 'That invitation code has expired.'");
    expect(login).toContain("INVITE_EXHAUSTED: 'That invitation code has already been used up.'");
    expect(login).toContain(
      "EMAIL_MISMATCH: 'That invitation code is bound to a different email address.'",
    );
  });

  // Slice a single handler body so per-handler assertions don't trip on the
  // same tokens appearing elsewhere in the file (requestCode and verifyCode
  // both legitimately read { code, message } from the *send-gate* response).
  function slice(start: string, end: string): string {
    const i = login.indexOf(start);
    const j = login.indexOf(end, i);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(i);
    return login.slice(i, j);
  }

  it('validateInvite reads only { valid } from /invite-only/validate (no fictional code/message)', () => {
    const body = slice('const validateInvite = useCallback', 'const requestCode = async');

    // The validate contract is { valid, expiresAt? } only — never code/message.
    expect(body).toContain('as { valid?: boolean }');
    expect(body).not.toMatch(/\bcode\?:/);
    expect(body).not.toMatch(/\bmessage\?:/);
    // The invalid branch shows honest "not valid" copy instead of mapping
    // fictional code/message fields that the endpoint never returns.
    expect(body).toContain('INVITE_ERROR_COPY.INVALID_INVITE');
    expect(body).not.toContain('errorCopy(data.code');
    expect(body).not.toContain('Something went wrong');
  });

  it('requestCode reaches the email-OTP send gate instead of blocking on the validate pre-flight', () => {
    const body = slice('const requestCode = async', 'const verifyCode = async');

    // The pre-flight guard that returned before setBusy/setError/setInviteCookie
    // (and before the send-time gate could return a specific code) is gone.
    expect(body).not.toContain('!(await validateInvite(inviteCode))) return');
    // The cookie is written and the send request is issued unconditionally.
    expect(body).toContain('setInviteCookie(inviteCode)');
    expect(body).toContain("email: normalizedEmail, type: 'sign-in'");
    // The gate's 403 body flows through errorCopy into the banner…
    expect(body).toContain('errorCopy(data.code, data.message)');
    expect(body).toContain('setError(copy)');
    // …and is mirrored onto the invite field so the input and banner agree on
    // the specific reason (only when a code was typed — never for the empty-code
    // INVITE_REQUIRED case, which belongs in the banner alone).
    expect(body).toContain('inviteOn && inviteCode.trim()');
    expect(body).toContain("setInviteState('invalid')");
    expect(body).toContain('setInviteMsg(copy)');
  });

  it('startOAuth keeps its pre-flight guard (OAuth callback 403 cannot reach the client)', () => {
    // Out of scope for this fix: the OAuth callback rollback 403 happens after a
    // browser redirect through Google/GitHub, so dropping the OAuth guard would
    // lose ALL client feedback for the social path. The provider-specific fix
    // (server-side pre-/sign-in/social gate or callback-rollback error query
    // param) is a follow-up. Pin that the guard stays so the regression is caught.
    const body = slice('const startOAuth = async', 'if (!sessionLoaded)');
    expect(body).toContain('!(await validateInvite(inviteCode))) return');
  });
});
