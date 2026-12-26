import { useEffect, useState } from 'react';

// Shared connector OAuth/install popup. The provider authorization always
// opens in a popup window; the original tab never leaves its context and
// receives instant completion notifications via BroadcastChannel + localStorage
// storage events (which survive Cross-Origin-Opener-Policy across x.com,
// accounts.google.com, github.com, login.live.com, and dash.cloudflare.com),
// plus a popup-closed polling fallback.

export type ConnectorOAuthProvider =
  | 'x'
  | 'gsc'
  | 'bing'
  | 'github'
  | 'cloudflare_email'
  | 'resend';

export type ConnectorOAuthCompletionEvent = {
  type: 'oauth_complete';
  provider: ConnectorOAuthProvider;
  siteId: number | null;
  ok: boolean;
  error?: string | null;
  at: number;
};

const OAUTH_CHANNEL_NAME = 'arcops-oauth-channel';
const OAUTH_COMPLETED_STORAGE_KEY = 'arcops:oauth-completed';
const PENDING_POPUP_STORAGE_KEY = 'arcops:pending-popup';
const PENDING_POPUP_TTL_MS = 15 * 60_000;

let isOpenerWindow = false;
let activePollTimer: number | null = null;
const INITIAL_LOCATION_SEARCH = typeof window !== 'undefined' ? window.location.search : '';
const INITIAL_LOCATION_PATHNAME = typeof window !== 'undefined' ? window.location.pathname : '';

const CONNECTOR_POPUP_NAMES = new Set([
  'arcops-github-install',
  'arcops-gsc-oauth',
  'arcops-bing-oauth',
  'arcops-x-oauth',
  'arcops-email-oauth',
]);

export function broadcastConnectorCompletion(
  event: Omit<ConnectorOAuthCompletionEvent, 'type' | 'at'>,
): void {
  if (typeof window === 'undefined') return;
  const payload: ConnectorOAuthCompletionEvent = {
    type: 'oauth_complete',
    ...event,
    at: Date.now(),
  };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(OAUTH_CHANNEL_NAME);
      bc.postMessage(payload);
      bc.close();
    }
  } catch {
    // Ignore BroadcastChannel errors
  }
  try {
    window.localStorage.setItem(OAUTH_COMPLETED_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
  try {
    window.dispatchEvent(
      new CustomEvent<ConnectorOAuthCompletionEvent>(OAUTH_COMPLETED_STORAGE_KEY, {
        detail: payload,
      }),
    );
  } catch {
    // Ignore CustomEvent errors
  }
}

export function subscribeConnectorCompletion(
  onComplete: (event: ConnectorOAuthCompletionEvent) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const seen = new Set<string>();
  const handlePayload = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const candidate = raw as Partial<ConnectorOAuthCompletionEvent>;
    if (candidate.type !== 'oauth_complete' || typeof candidate.provider !== 'string') return;
    const key = `${candidate.provider}:${candidate.siteId ?? 0}:${candidate.at ?? 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    onComplete({
      type: 'oauth_complete',
      provider: candidate.provider as ConnectorOAuthProvider,
      siteId: typeof candidate.siteId === 'number' ? candidate.siteId : null,
      ok: Boolean(candidate.ok),
      error: typeof candidate.error === 'string' ? candidate.error : null,
      at: typeof candidate.at === 'number' ? candidate.at : Date.now(),
    });
  };

  let bc: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(OAUTH_CHANNEL_NAME);
      bc.onmessage = (msg) => handlePayload(msg.data);
    }
  } catch {
    bc = null;
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== OAUTH_COMPLETED_STORAGE_KEY || !event.newValue) return;
    try {
      handlePayload(JSON.parse(event.newValue));
    } catch {
      // Ignore malformed storage payload
    }
  };

  const onCustom = (event: Event) => {
    handlePayload((event as CustomEvent<ConnectorOAuthCompletionEvent>).detail);
  };

  window.addEventListener('storage', onStorage);
  window.addEventListener(OAUTH_COMPLETED_STORAGE_KEY, onCustom);
  return () => {
    if (bc) {
      try {
        bc.close();
      } catch {
        // Ignore close errors
      }
    }
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(OAUTH_COMPLETED_STORAGE_KEY, onCustom);
  };
}

function readPendingPopup(): { name: string; openedAt: number } | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PENDING_POPUP_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { name?: string; openedAt?: number } | null;
    if (
      parsed &&
      typeof parsed.name === 'string' &&
      typeof parsed.openedAt === 'number' &&
      Date.now() - parsed.openedAt < PENDING_POPUP_TTL_MS
    ) {
      return { name: parsed.name, openedAt: parsed.openedAt };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function clearPendingPopup(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(PENDING_POPUP_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function openConnectorPopup(
  url: string,
  name: string,
  options?: { onClosed?: () => void },
): void {
  if (typeof window === 'undefined') return;
  isOpenerWindow = true;
  if (CONNECTOR_POPUP_NAMES.has(name)) {
    try {
      window.localStorage.setItem(
        PENDING_POPUP_STORAGE_KEY,
        JSON.stringify({ name, openedAt: Date.now() }),
      );
    } catch {
      // Ignore storage errors
    }
  }
  const popup = window.open(url, name, 'popup,width=980,height=720');
  if (!popup) {
    isOpenerWindow = false;
    clearPendingPopup();
    window.location.assign(url);
    return;
  }
  if (!options?.onClosed) return;
  if (activePollTimer !== null) {
    window.clearInterval(activePollTimer);
    activePollTimer = null;
  }
  const startedAt = Date.now();
  if (popup) {
    activePollTimer = window.setInterval(() => {
      if (Date.now() - startedAt > PENDING_POPUP_TTL_MS) {
        if (activePollTimer !== null) {
          window.clearInterval(activePollTimer);
          activePollTimer = null;
        }
        return;
      }
      // Wait at least 1.5s before treating popup.closed as real closure so
      // strict Cross-Origin-Opener-Policy headers don't false-trigger on open.
      if (Date.now() - startedAt > 1_500 && popup.closed) {
        if (activePollTimer !== null) {
          window.clearInterval(activePollTimer);
          activePollTimer = null;
        }
        options.onClosed?.();
      }
    }, 500);
  }
}

function stripQueryParams(keys: string[]): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  let mutated = false;
  for (const key of keys) {
    if (params.has(key)) {
      params.delete(key);
      mutated = true;
    }
  }
  if (!mutated) return;
  const searchStr = params.toString();
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${searchStr ? `?${searchStr}` : ''}${window.location.hash}`,
  );
}

// Provider install/OAuth flows run in a named popup (openConnectorPopup), so
// the provider's final redirect lands back in this app INSIDE the popup.
// Even when the provider sets Cross-Origin-Opener-Policy (which severs
// window.opener and can clear window.name), ConnectorPopupAutoClose detects
// the callback parameters, broadcasts completion to the original tab over
// BroadcastChannel + localStorage, and closes the popup window.
export function ConnectorPopupAutoClose() {
  const [popupState, setPopupState] = useState<'none' | 'completing' | 'connected' | 'error'>(
    'none',
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    const initialParams = new URLSearchParams(INITIAL_LOCATION_SEARCH);
    const liveParams = new URLSearchParams(window.location.search);
    const getParam = (key: string): string | null => liveParams.get(key) ?? initialParams.get(key);
    const pendingPopup = !isOpenerWindow ? readPendingPopup() : null;
    const isPopupContext =
      !isOpenerWindow &&
      (Boolean(window.opener) || CONNECTOR_POPUP_NAMES.has(window.name) || Boolean(pendingPopup));

    const scheduleAutoClose = (keysToStrip: string[]) => {
      window.setTimeout(() => {
        try {
          window.close();
        } catch {
          // Ignore close errors
        }
      }, 650);
      // If this happened inside a regular tab (or the browser blocked window.close),
      // clean the URL query params and dismiss the overlay so the page stays usable.
      window.setTimeout(() => {
        stripQueryParams(keysToStrip);
        if (!window.opener && !CONNECTOR_POPUP_NAMES.has(window.name)) {
          setPopupState('none');
        }
      }, 1_600);
    };

    const effectivePathname = window.location.pathname || INITIAL_LOCATION_PATHNAME;
    const pathSiteMatch = /\/sites\/(\d+)(?:\/|$)/.exec(effectivePathname);
    const pathSiteId = pathSiteMatch?.[1] ? Number(pathSiteMatch[1]) : null;

    // 1. X (Twitter) OAuth 2.0 / 1.0a callback
    const oauth1Token = getParam('oauth_token') ?? '';
    const oauth1Verifier = getParam('oauth_verifier') ?? '';
    const oauth1Denied = getParam('denied') ?? '';
    const code = (getParam('code') || oauth1Verifier) ?? '';
    const state = (getParam('state') || oauth1Token) ?? '';
    const oauthError =
      getParam('error_description') ||
      getParam('error') ||
      (oauth1Denied ? 'Authorization was declined on X.' : '');
    const xMatch = /^x_oauth_(\d+)_[a-f0-9]+$/.exec(state);
    const resolvedXSiteId = xMatch
      ? Number(xMatch[1])
      : Number(getParam('x_site') || pathSiteId || 0);

    if (
      xMatch ||
      Boolean(oauth1Token || oauth1Denied) ||
      window.name === 'arcops-x-oauth' ||
      (pendingPopup?.name === 'arcops-x-oauth' && Boolean(oauthError))
    ) {
      clearPendingPopup();
      const xStripKeys = [
        'code',
        'state',
        'error',
        'error_description',
        'oauth_token',
        'oauth_verifier',
        'denied',
        'x_site',
      ];
      if (oauthError || !code || !state || !resolvedXSiteId) {
        const msg = oauthError
          ? `X authorization was declined or failed: ${oauthError}`
          : 'X authorization did not return a valid code.';
        setErrorMessage(msg);
        setPopupState('error');
        broadcastConnectorCompletion({
          provider: 'x',
          siteId: resolvedXSiteId || null,
          ok: false,
          error: msg,
        });
        return;
      }
      const targetSiteId = resolvedXSiteId;
      setPopupState('completing');
      void fetch(`/api/sites/${targetSiteId}/social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'complete_x_oauth', code, state }),
      })
        .then(async (res) => {
          if (!res.ok) {
            const payload = (await res.json().catch(() => null)) as {
              error?: { message?: string } | string;
              message?: string;
            } | null;
            const msg =
              typeof payload?.error === 'object' && payload?.error?.message
                ? payload.error.message
                : typeof payload?.error === 'string'
                  ? payload.error
                  : payload?.message || `Failed to complete X authorization (${res.status}).`;
            setErrorMessage(msg);
            setPopupState('error');
            broadcastConnectorCompletion({
              provider: 'x',
              siteId: targetSiteId,
              ok: false,
              error: msg,
            });
            return;
          }
          setPopupState('connected');
          broadcastConnectorCompletion({
            provider: 'x',
            siteId: targetSiteId,
            ok: true,
          });
          scheduleAutoClose(xStripKeys);
        })
        .catch(() => {
          const msg = 'Network error while completing X authorization.';
          setErrorMessage(msg);
          setPopupState('error');
          broadcastConnectorCompletion({
            provider: 'x',
            siteId: targetSiteId,
            ok: false,
            error: msg,
          });
        });
      return;
    }

    // 2. Google Search Console / GA4 OAuth callback (?gsc_connected=1 | ?gsc_error=...)
    const gscConnected = getParam('gsc_connected') === '1';
    const gscError = getParam('gsc_error');
    if (gscConnected || gscError || window.name === 'arcops-gsc-oauth') {
      clearPendingPopup();
      const err =
        gscError ||
        (!gscConnected ? getParam('error') || 'Google authorization did not complete.' : null);
      broadcastConnectorCompletion({
        provider: 'gsc',
        siteId: pathSiteId,
        ok: gscConnected && !err,
        error: err,
      });
      if (!isPopupContext) return;
      if (err || !gscConnected) {
        setErrorMessage(err);
        setPopupState('error');
        return;
      }
      setPopupState('connected');
      scheduleAutoClose(['gsc_connected', 'gsc_error', 'error']);
      return;
    }

    // 3. GitHub App install callback (?github_connected=1 | ?github_error=...)
    const githubConnected = getParam('github_connected') === '1';
    const githubError = getParam('github_error');
    if (githubConnected || githubError || window.name === 'arcops-github-install') {
      clearPendingPopup();
      const err =
        githubError ||
        (!githubConnected ? getParam('error') || 'GitHub authorization did not complete.' : null);
      broadcastConnectorCompletion({
        provider: 'github',
        siteId: pathSiteId,
        ok: githubConnected && !err,
        error: err,
      });
      if (!isPopupContext) return;
      if (err || !githubConnected) {
        setErrorMessage(err);
        setPopupState('error');
        return;
      }
      setPopupState('connected');
      scheduleAutoClose(['github_connected', 'github_error', 'error']);
      return;
    }

    // 4. Bing Webmaster OAuth callback (?bing=connected | ?bing=denied | ?bing=error)
    const bingParam = getParam('bing');
    if (bingParam || window.name === 'arcops-bing-oauth') {
      clearPendingPopup();
      const bingConnected = bingParam === 'connected';
      const err =
        bingParam === 'denied'
          ? 'Bing authorization was declined.'
          : bingParam === 'error'
            ? getParam('code') || 'Bing authorization failed.'
            : !bingConnected
              ? getParam('error') || 'Bing authorization did not complete.'
              : null;
      broadcastConnectorCompletion({
        provider: 'bing',
        siteId: pathSiteId,
        ok: bingConnected && !err,
        error: err,
      });
      if (!isPopupContext) return;
      if (err || !bingConnected) {
        setErrorMessage(err);
        setPopupState('error');
        return;
      }
      setPopupState('connected');
      scheduleAutoClose(['bing', 'code', 'error']);
      return;
    }

    // 5. Cloudflare Email / Resend OAuth callback (?email_connected=... | ?email_error=...)
    const emailConnected = getParam('email_connected');
    const emailError = getParam('email_error');
    if (emailConnected || emailError || window.name === 'arcops-email-oauth') {
      clearPendingPopup();
      const provider: ConnectorOAuthProvider =
        emailConnected === 'resend' ? 'resend' : 'cloudflare_email';
      const err =
        emailError || (!emailConnected ? 'Email provider authorization did not complete.' : null);
      broadcastConnectorCompletion({
        provider,
        siteId: pathSiteId,
        ok: Boolean(emailConnected) && !err,
        error: err,
      });
      if (!isPopupContext) return;
      if (err || !emailConnected) {
        setErrorMessage(err);
        setPopupState('error');
        return;
      }
      setPopupState('connected');
      scheduleAutoClose(['email_connected', 'email_error']);
      return;
    }
  }, []);

  if (popupState === 'none') return null;
  if (popupState === 'completing') {
    return (
      <div className="connector-popup-finish" role="status">
        Completing authorization…
      </div>
    );
  }
  if (popupState === 'error') {
    return (
      <div className="connector-popup-finish" role="alert">
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
          <span>
            {errorMessage ||
              'Authorization could not be completed. Close this window and try again.'}
          </span>
          <button
            type="button"
            onClick={() => {
              try {
                window.close();
              } catch {
                // Ignore
              }
              setPopupState('none');
            }}
            style={{
              height: 30,
              padding: '0 14px',
              borderRadius: 999,
              border: '1px solid oklch(88% 0.004 260)',
              background: 'var(--surface)',
              color: 'var(--text)',
              font: 'inherit',
              fontSize: 12.5,
              fontWeight: 560,
              cursor: 'pointer',
            }}
          >
            Close window
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="connector-popup-finish" role="status">
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
        <span>Connected. This window closes automatically, continue in the original tab.</span>
        <button
          type="button"
          onClick={() => {
            try {
              window.close();
            } catch {
              // Ignore
            }
            setPopupState('none');
          }}
          style={{
            height: 30,
            padding: '0 14px',
            borderRadius: 999,
            border: '1px solid oklch(88% 0.004 260)',
            background: 'var(--surface)',
            color: 'var(--text)',
            font: 'inherit',
            fontSize: 12.5,
            fontWeight: 560,
            cursor: 'pointer',
          }}
        >
          Close window
        </button>
      </div>
    </div>
  );
}
