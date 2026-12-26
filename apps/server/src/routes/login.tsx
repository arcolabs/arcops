import { createFileRoute, Link, Navigate, useNavigate } from '@tanstack/react-router';
import { XIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { authContinueHref, normalizeAuthReturnTo } from '@/lib/auth-routing';
import {
  type ShareAttributionParams,
  extractShareAttribution,
  hasShareAttribution,
  mergeShareAttribution,
  mergeShareAttributionIntoReturnTo,
  persistShareAttribution,
  readShareAttribution,
} from '@/lib/share-attribution';
import { ArcopsWordmark } from '@/ui/logo';
import { HomePage } from '@/ui/marketing/home/home-page';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';

export const Route = createFileRoute('/login')({
  validateSearch: (
    search: Record<string, unknown>,
  ): ShareAttributionParams & {
    email?: string;
    invite?: string;
    orgInvite?: string;
    inviteOnly?: true;
    mode?: 'password';
    reauth?: true;
    returnTo?: string;
  } => ({
    ...extractShareAttribution(search),
    email: typeof search.email === 'string' && search.email ? search.email : undefined,
    invite: typeof search.invite === 'string' && search.invite ? search.invite : undefined,
    orgInvite:
      typeof search.orgInvite === 'string' && search.orgInvite ? search.orgInvite : undefined,
    inviteOnly:
      search.inviteOnly === '1' ||
      search.inviteOnly === 1 ||
      search.inviteOnly === 'true' ||
      search.inviteOnly === true
        ? true
        : undefined,
    mode: search.mode === 'password' ? 'password' : undefined,
    reauth:
      search.reauth === '1' ||
      search.reauth === 1 ||
      search.reauth === 'true' ||
      search.reauth === true
        ? true
        : undefined,
    returnTo: normalizeAuthReturnTo(search.returnTo),
  }),
  component: LoginPage,
});

type Session = { user?: { email?: string }; session?: { id?: string } } | null;
type InviteState = 'idle' | 'checking' | 'valid' | 'invalid' | 'softfail';

const INVITE_ERROR_COPY: Record<string, string> = {
  INVITE_REQUIRED: 'An invitation code is required for new accounts.',
  INVALID_INVITE: 'That invitation code is not valid.',
  INVITE_EXPIRED: 'That invitation code has expired.',
  INVITE_EXHAUSTED: 'That invitation code has already been used up.',
  EMAIL_MISMATCH: 'That invitation code is bound to a different email address.',
};

function errorCopy(code: unknown, fallback: unknown): string {
  if (typeof code === 'string' && INVITE_ERROR_COPY[code]) return INVITE_ERROR_COPY[code];
  if (typeof fallback === 'string' && fallback) return fallback;
  return 'Something went wrong. Try again.';
}

function setInviteCookie(code: string): void {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  const value = code.trim();
  document.cookie = value
    ? `ba-invite-code=${encodeURIComponent(value)}; path=/; max-age=600; SameSite=Lax${secure}`
    : `ba-invite-code=; path=/; max-age=0; SameSite=Lax${secure}`;
}

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 256 262" aria-hidden="true" focusable="false">
      <path
        fill="#4285f4"
        d="M255.878 133.451c0-10.734-.871-18.567-2.756-26.69H130.55v48.448h71.947c-1.45 12.04-9.283 30.172-26.69 42.356l-.244 1.622l38.755 30.023l2.685.268c24.659-22.774 38.875-56.282 38.875-96.027"
      />
      <path
        fill="#34a853"
        d="M130.55 261.1c35.248 0 64.839-11.605 86.453-31.622l-41.196-31.913c-11.024 7.688-25.82 13.055-45.257 13.055c-34.523 0-63.824-22.773-74.269-54.25l-1.531.13l-40.298 31.187l-.527 1.465C35.393 231.798 79.49 261.1 130.55 261.1"
      />
      <path
        fill="#fbbc05"
        d="M56.281 156.37c-2.756-8.123-4.351-16.827-4.351-25.82c0-8.994 1.595-17.697 4.206-25.82l-.073-1.73L15.26 71.312l-1.335.635C5.077 89.644 0 109.517 0 130.55s5.077 40.905 13.925 58.602z"
      />
      <path
        fill="#eb4335"
        d="M130.55 50.479c24.514 0 41.05 10.589 50.479 19.438l36.844-35.974C195.245 12.91 165.798 0 130.55 0C79.49 0 35.393 29.301 13.925 71.947l42.211 32.783c10.59-31.477 39.891-54.251 74.414-54.251"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

export type LoginDialogProps = {
  initialEmail?: string;
  initialPasswordMode?: boolean;
  invite?: string;
  inviteOnly?: boolean;
  orgInvite?: string;
  reauth?: boolean;
  returnTo?: string;
  share?: ShareAttributionParams;
  onClose?: () => void;
  standalone?: boolean;
};

export function openLoginModal(detail: { returnTo?: string; email?: string } = {}): boolean {
  if (typeof window === 'undefined') return false;
  const ev = new CustomEvent('arcops:open-login', {
    detail,
    cancelable: true,
  });
  window.dispatchEvent(ev);
  return ev.defaultPrevented;
}

export function LoginDialogCard({
  initialEmail,
  initialPasswordMode = false,
  invite,
  inviteOnly,
  orgInvite,
  reauth = false,
  returnTo: requestedReturnTo,
  share,
  onClose,
  standalone = false,
}: LoginDialogProps) {
  const [session, setSession] = useState<Session>(null);
  const [sessionLoaded, setSessionLoaded] = useState(!standalone);
  const [storedShare, setStoredShare] = useState<ShareAttributionParams>({});
  const [email, setEmail] = useState(initialEmail ?? '');
  const [passwordMode, setPasswordMode] = useState(initialPasswordMode);
  const [password, setPassword] = useState('');
  const [sentEmail, setSentEmail] = useState('');

  useEffect(() => {
    if (initialPasswordMode) setPasswordMode(true);
  }, [initialPasswordMode]);
  const [otp, setOtp] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState<'' | 'github' | 'google'>('');
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [inviteOn, setInviteOn] = useState(Boolean(inviteOnly));
  const [inviteCode, setInviteCode] = useState(invite ?? '');
  const [inviteState, setInviteState] = useState<InviteState>('idle');
  const [inviteMsg, setInviteMsg] = useState('');
  const lastCheckedCode = useRef('');

  useEffect(() => {
    const hasOnboardingIntent =
      requestedReturnTo === '/onboarding' || Boolean(requestedReturnTo?.startsWith('/onboarding?'));
    const hasShareReferrer =
      typeof document !== 'undefined' &&
      Boolean(document.referrer) &&
      (() => {
        try {
          const refUrl = new URL(document.referrer);
          return (
            refUrl.origin === window.location.origin &&
            (refUrl.pathname.startsWith('/s/') || refUrl.searchParams.has('share_id'))
          );
        } catch {
          return false;
        }
      })();
    if (hasShareAttribution(share) || hasOnboardingIntent || hasShareReferrer) {
      setStoredShare(readShareAttribution());
    }
    if (share) persistShareAttribution(share);
  }, [requestedReturnTo, share]);

  const activeShare = mergeShareAttribution(share, storedShare);
  const returnTo = mergeShareAttributionIntoReturnTo(requestedReturnTo, activeShare);

  useEffect(() => {
    if (!standalone) return;
    fetch('/api/auth/get-session', { credentials: 'include' })
      .then(async (res) => (await res.json().catch(() => null)) as Session)
      .then(setSession)
      .catch(() => setSession(null))
      .finally(() => setSessionLoaded(true));
  }, [standalone]);

  useEffect(() => {
    if (inviteOnly) return;
    let cancelled = false;
    fetch('/api/auth/invite-only/config', { credentials: 'include' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json().catch(() => ({}))) as { enabled?: boolean };
      })
      .then((data) => {
        if (!cancelled) setInviteOn(data.enabled === true);
      })
      .catch(() => {
        if (!cancelled) setInviteOn(false);
      });
    return () => {
      cancelled = true;
    };
  }, [inviteOnly]);

  const validateInvite = useCallback(
    async (code: string): Promise<boolean> => {
      const trimmed = code.trim();
      if (!trimmed) return true;
      if (trimmed === lastCheckedCode.current && inviteState !== 'checking') {
        return inviteState === 'valid' || inviteState === 'softfail';
      }
      lastCheckedCode.current = trimmed;
      setInviteState('checking');
      setInviteMsg('');
      try {
        const res = await fetch('/api/auth/invite-only/validate', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: trimmed }),
        });
        // /invite-only/validate returns only { valid, expiresAt? } and never
        // characterizes why a code is invalid (revoked/expired/exhausted/unknown).
        // Show honest "not valid" copy here; the specific reason surfaces from
        // the /email-otp/send-verification-otp before-hook after Continue.
        const data = (await res.json().catch(() => ({}))) as { valid?: boolean };
        if (res.ok && data.valid) {
          setInviteState('valid');
          setInviteMsg('Invitation accepted.');
          return true;
        }
        if (res.status === 404 || res.status >= 500) throw new Error(String(res.status));
        setInviteState('invalid');
        setInviteMsg(INVITE_ERROR_COPY.INVALID_INVITE);
        return false;
      } catch (cause) {
        console.warn('[login] invite validation unavailable:', cause);
        setInviteState('softfail');
        setInviteMsg('Invitation validation is temporarily unavailable. You can still continue.');
        return true;
      }
    },
    [inviteState],
  );

  useEffect(() => {
    if (inviteOn && invite && inviteState === 'idle') void validateInvite(invite);
  }, [invite, inviteOn, inviteState, validateInvite]);

  useEffect(() => {
    if (!sentEmail || resendAt <= now) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [now, resendAt, sentEmail]);

  const requestCode = async (targetEmail: string) => {
    const normalizedEmail = targetEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    setInviteCookie(inviteCode);
    setError('');
    setBusy(true);
    try {
      const res = await fetch('/api/auth/email-otp/send-verification-otp', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: normalizedEmail, type: 'sign-in' }),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
      if (!res.ok) {
        // The send-time gate owns the authoritative verdict and emits the
        // granular 403 code (INVALID_INVITE / INVITE_EXPIRED / INVITE_EXHAUSTED /
        // EMAIL_MISMATCH). Mirror it onto the invite field so the input and
        // the banner show the same specific reason.
        const copy = errorCopy(data.code, data.message);
        setError(copy);
        if (inviteOn && inviteCode.trim()) {
          setInviteState('invalid');
          setInviteMsg(copy);
        }
        return;
      }
      setEmail(normalizedEmail);
      setSentEmail(normalizedEmail);
      setOtp('');
      setNow(Date.now());
      setResendAt(Date.now() + 60_000);
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const verifyCode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = otp.replace(/\D/g, '');
    if (code.length !== 6) {
      setError('Enter the 6-digit code from your email.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const res = await fetch('/api/auth/sign-in/email-otp', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: sentEmail,
          otp: code,
          name: sentEmail.split('@')[0],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
      if (!res.ok) {
        setError(errorCopy(data.code, data.message ?? 'That code is invalid or has expired.'));
        return;
      }
      // Authentication changes the current principal. A deliberate document
      // reset prevents anonymous or previous-account query data surviving it.
      persistShareAttribution(activeShare);
      window.location.replace(authContinueHref({ returnTo, orgInvite }));
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const signInWithPassword = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const res = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: normalizedEmail, password }),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
      if (!res.ok) {
        setError(
          res.status === 401
            ? 'Invalid email or password.'
            : errorCopy(data.code, data.message ?? 'Invalid email or password.'),
        );
        return;
      }
      persistShareAttribution(activeShare);
      window.location.replace(authContinueHref({ returnTo, orgInvite }));
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const startOAuth = async (provider: 'github' | 'google') => {
    if (inviteCode.trim() && !(await validateInvite(inviteCode))) return;
    setInviteCookie(inviteCode);
    persistShareAttribution(activeShare);
    setError('');
    setOauthBusy(provider);
    const label = provider === 'github' ? 'GitHub' : 'Google';
    try {
      const res = await fetch('/api/auth/sign-in/social', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider,
          callbackURL: authContinueHref({ returnTo, orgInvite }),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { url?: string };
      if (!res.ok || !data.url) {
        setError(`Could not start ${label} sign-in. Try again.`);
        return;
      }
      window.location.href = data.url;
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setOauthBusy('');
    }
  };

  if (!sessionLoaded) return null;
  if (session?.user && !reauth) {
    const carryShare = !returnTo && hasShareAttribution(activeShare) ? activeShare : {};
    return <Navigate to="/auth/continue" search={{ returnTo, orgInvite, ...carryShare }} replace />;
  }

  const resendSeconds = Math.max(0, Math.ceil((resendAt - now) / 1_000));
  const planIntent = returnTo?.includes('plan=studio_v2')
    ? 'studio_v2'
    : returnTo?.includes('plan=growth_v2')
      ? 'growth_v2'
      : returnTo?.includes('plan=starter_v2')
        ? 'starter_v2'
        : returnTo?.includes('plan=cloud_free')
          ? 'cloud_free'
          : returnTo?.includes('plan=starter')
            ? 'starter'
            : returnTo?.includes('plan=pro')
              ? 'pro'
              : null;
  const planTitle =
    planIntent === 'studio_v2'
      ? 'Get started with Studio'
      : planIntent === 'growth_v2'
        ? 'Get started with Growth'
        : planIntent === 'starter_v2'
          ? 'Get started with Starter'
          : planIntent === 'cloud_free'
            ? 'Get started with Cloud Free'
            : planIntent === 'starter'
              ? 'Get started with Starter'
              : planIntent === 'pro'
                ? 'Get started with Studio'
                : 'Get started with Arcops';
  const annualIntent = returnTo?.includes('interval=year') ?? false;
  const planSubtitle =
    planIntent === 'studio_v2'
      ? annualIntent
        ? 'Sign in or create an account to start Studio ($79/month billed annually at $948/yr).'
        : 'Sign in or create an account to start Studio ($99/month, $79/mo annual).'
      : planIntent === 'growth_v2'
        ? annualIntent
          ? 'Sign in or create an account to start Growth ($39/month billed annually at $468/yr).'
          : 'Sign in or create an account to start Growth ($49/month, $39/mo annual).'
        : planIntent === 'starter_v2'
          ? annualIntent
            ? 'Sign in or create an account to start Starter ($15/month billed annually at $180/yr).'
            : 'Sign in or create an account to start Starter ($19/month, $15/mo annual).'
          : planIntent === 'cloud_free'
            ? 'Sign in or create a free Cloud account ($0/month, no credit card required).'
            : planIntent === 'starter'
              ? 'Sign in or create an account to start Starter ($19/month).'
              : planIntent === 'pro'
                ? 'Sign in or create an account to start Studio ($99/month).'
                : 'Sign in or create a free account. No credit card required.';
  const websiteMatch = returnTo?.match(/[?&]website=([^&]+)/);
  const websiteIntent = websiteMatch ? decodeURIComponent(websiteMatch[1]) : null;

  return (
    <div className="mkt-login-card">
      <div className="mkt-login-top">
        <ArcopsWordmark className="mkt-login-wordmark" />
        {onClose && (
          <button
            type="button"
            className="mkt-login-close"
            onClick={onClose}
            aria-label="Close sign in dialog"
          >
            <XIcon size={17} aria-hidden="true" />
          </button>
        )}
      </div>

      <h1 className="mkt-login-title">
        {sentEmail
          ? 'Enter verification code'
          : websiteIntent
            ? `Continue with ${websiteIntent}`
            : planTitle}
      </h1>
      <p className="mkt-login-sub">
        {sentEmail ? (
          <>
            Sent to <strong>{sentEmail}</strong>
          </>
        ) : orgInvite ? (
          'Sign in to accept your workspace invitation.'
        ) : (
          planSubtitle
        )}
      </p>

      {error && (
        <div className="mkt-login-error" role="alert">
          {error}
        </div>
      )}

      {sentEmail ? (
        <form className="mkt-login-form" onSubmit={(event) => void verifyCode(event)}>
          <input
            className="mkt-login-input is-code"
            id="lg-code"
            name="code"
            aria-label="6-digit verification code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            placeholder="000000"
            value={otp}
            onChange={(event) => setOtp(event.target.value.replace(/\D/g, '').slice(0, 6))}
            autoFocus
            required
          />
          <button className="mkt-login-submit" type="submit" disabled={busy}>
            {busy ? 'Verifying…' : 'Continue'}
          </button>
          <div className="mkt-login-code-links">
            <button
              className="mkt-login-text-btn"
              type="button"
              disabled={busy || resendSeconds > 0}
              onClick={() => void requestCode(sentEmail)}
            >
              {resendSeconds > 0 ? `Resend in ${resendSeconds}s` : 'Resend code'}
            </button>
            <button
              className="mkt-login-text-btn"
              type="button"
              onClick={() => {
                setSentEmail('');
                setOtp('');
                setError('');
              }}
            >
              Use another email
            </button>
          </div>
        </form>
      ) : (
        <>
          <button
            className="mkt-login-google-btn"
            type="button"
            onClick={() => void startOAuth('google')}
            disabled={oauthBusy !== ''}
          >
            <GoogleMark />
            <span>{oauthBusy === 'google' ? 'Redirecting…' : 'Continue with Google'}</span>
          </button>

          <div className="mkt-login-divider">
            <span>or</span>
          </div>

          {passwordMode ? (
            <form className="mkt-login-form" onSubmit={(event) => void signInWithPassword(event)}>
              <input
                className="mkt-login-input"
                id="lg-email"
                name="email"
                type="email"
                aria-label="Email address"
                autoComplete="email"
                placeholder="Enter your email address…"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
              <input
                className="mkt-login-input"
                id="lg-password"
                name="password"
                type="password"
                aria-label="Password"
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
              <button className="mkt-login-submit" type="submit" disabled={busy}>
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
              <div className="mkt-login-mode-toggle">
                <button
                  className="mkt-login-text-btn"
                  type="button"
                  onClick={() => {
                    setPasswordMode(false);
                    setPassword('');
                    setError('');
                  }}
                >
                  Use email code instead
                </button>
              </div>
            </form>
          ) : (
            <form
              className="mkt-login-form"
              onSubmit={(event) => {
                event.preventDefault();
                void requestCode(email);
              }}
            >
              <input
                className="mkt-login-input"
                id="lg-email"
                name="email"
                type="email"
                aria-label="Email address"
                autoComplete="email"
                placeholder="Enter your email address…"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />

              {inviteOn && (
                <div className="mkt-login-invite-wrap">
                  <input
                    className={`mkt-login-input${inviteState === 'invalid' ? ' is-error' : ''}`}
                    id="lg-invite"
                    name="inviteCode"
                    aria-label="Invitation code (new accounts only)"
                    placeholder="Invitation code (optional for existing users)"
                    value={inviteCode}
                    onChange={(event) => {
                      setInviteCode(event.target.value);
                      setInviteState('idle');
                      setInviteMsg('');
                      lastCheckedCode.current = '';
                    }}
                    onBlur={() => {
                      if (inviteCode.trim()) void validateInvite(inviteCode);
                    }}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={inviteState === 'invalid'}
                  />
                  {inviteState !== 'idle' && (
                    <div className="mkt-login-invite-hint">
                      {inviteState === 'checking' && 'Checking invitation…'}
                      {inviteState === 'valid' && (
                        <>
                          <CheckIcon /> {inviteMsg}
                        </>
                      )}
                      {(inviteState === 'invalid' || inviteState === 'softfail') && inviteMsg}
                    </div>
                  )}
                </div>
              )}

              <button className="mkt-login-submit" type="submit" disabled={busy}>
                {busy ? 'Sending code…' : 'Continue with email'}
              </button>
              <div className="mkt-login-mode-toggle">
                <button
                  className="mkt-login-text-btn"
                  type="button"
                  onClick={() => {
                    setPasswordMode(true);
                    setError('');
                  }}
                >
                  Sign in with password
                </button>
              </div>
            </form>
          )}
        </>
      )}

      <p className="mkt-login-legal">
        By continuing, you agree to our <Link to="/terms">Terms</Link> and{' '}
        <Link to="/privacy-policy">Privacy Policy</Link>.
      </p>
    </div>
  );
}

export function LoginModal({
  open,
  returnTo,
  initialEmail,
  initialPasswordMode = false,
  invite,
  inviteOnly,
  orgInvite,
  reauth = false,
  share,
  standalone = false,
  onClose,
}: {
  open: boolean;
  returnTo?: string;
  initialEmail?: string;
  initialPasswordMode?: boolean;
  invite?: string;
  inviteOnly?: boolean;
  orgInvite?: string;
  reauth?: boolean;
  share?: ShareAttributionParams;
  standalone?: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  return (
    <div
      className="mkt-login-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Sign in to Arcops"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <LoginDialogCard
        returnTo={returnTo}
        initialEmail={initialEmail}
        initialPasswordMode={initialPasswordMode}
        invite={invite}
        inviteOnly={inviteOnly}
        orgInvite={orgInvite}
        reauth={reauth}
        share={share}
        onClose={onClose}
        standalone={standalone}
      />
    </div>
  );
}

function LoginPage() {
  const search = Route.useSearch();
  const { email: initialEmail, invite, inviteOnly, mode, orgInvite, reauth, returnTo } = search;
  const share = useMemo(
    () => extractShareAttribution(search as Record<string, unknown>),
    [
      search.share_id,
      search.share_domain,
      search.utm_source,
      search.utm_medium,
      search.utm_campaign,
      search.utm_content,
      search.utm_term,
    ],
  );
  const navigate = useNavigate();

  return (
    <>
      <HomePage />
      <LoginModal
        open
        initialEmail={initialEmail}
        initialPasswordMode={mode === 'password'}
        invite={invite}
        inviteOnly={inviteOnly}
        orgInvite={orgInvite}
        reauth={Boolean(reauth)}
        returnTo={returnTo}
        share={share}
        standalone
        onClose={() => void navigate({ to: '/' })}
      />
    </>
  );
}
