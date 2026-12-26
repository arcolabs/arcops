// src/lib/invite-register-path.ts
//
// KEH-189: Single source of truth for the SPA register path.
//
// The better-auth-invitation-only plugin's `registerPath` config (auth.ts) and
// the `buildInviteUrl` call (invite-admin.ts) MUST agree on the path segment
// where the SPA mounts its invite-aware login/signup page. Previously these
// were two independent literals ('/login' vs '/register') that drifted,
// producing invite URLs that 404. This shared constant eliminates the second
// source.
//
// NOTE: This is the *display* path only — it does NOT affect invite-code
// generation, hashing, expiry, or redemption. Those parameters live in
// invite-admin.ts (DEFAULT_CODE_LENGTH_BYTES / DEFAULT_EXPIRES_SECONDS) and
// must stay pinned to the plugin's defaults for hash compatibility.

/** SPA route that handles `?invite=<code>` for signup. */
export const INVITE_REGISTER_PATH = '/login';
