(function () {
  'use strict';
  var w = window;
  var d = document;
  if (w.__arcops_widget_loaded) return;
  w.__arcops_widget_loaded = true;

  var script = d.currentScript;
  var pk = script ? script.getAttribute('data-widget') || '' : '';
  var initialTheme = script ? script.getAttribute('data-theme') || '' : '';
  var widgetOrigin = '';
  try {
    widgetOrigin = script && script.src ? new URL(script.src).origin : w.location.origin;
  } catch (e) {
    widgetOrigin = w.location.origin;
  }

  var validInitialTheme =
    initialTheme === 'dark' || initialTheme === 'light' || initialTheme === 'auto';
  var state = {
    publicKey: pk,
    auth: null,
    authKey: null,
    authSentKey: null,
    authRejectedKey: null,
    onAuthExpired: null,
    isOpen: false,
    unreadCount: 0,
    iframeReady: false,
    iframe: null,
    panel: null,
    button: null,
    unreadDot: null,
    shadow: null,
    host: null,
    position: 'bottom-right',
    accentColor: '#111214',
    appearance: validInitialTheme ? initialTheme : 'auto',
    themeOverride: validInitialTheme,
    savedDocOverflow: null,
  };

  function isMobileViewport() {
    try {
      return w.innerWidth <= 520;
    } catch (e) {
      return false;
    }
  }

  function resolveIsDark() {
    if (state.appearance === 'dark') return true;
    if (state.appearance === 'light') return false;
    try {
      return Boolean(w.matchMedia && w.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (e) {
      return false;
    }
  }

  function isAuthTimestampFresh(auth) {
    if (!auth) return false;
    var ts = Number(auth.ts);
    if (!isFinite(ts) || ts <= 0) return false;
    var nowSec = Math.floor(Date.now() / 1000);
    return Math.abs(nowSec - ts) <= 240;
  }

  function notifyHostAuthExpired() {
    state.authSentKey = null;
    if (typeof state.onAuthExpired === 'function') {
      try {
        state.onAuthExpired({ publicKey: state.publicKey });
      } catch (e) {}
    }
    try {
      w.dispatchEvent(
        new CustomEvent('arcops:widget:auth-expired', {
          detail: { publicKey: state.publicKey },
        }),
      );
    } catch (e) {}
  }

  function validPk(v) {
    return typeof v === 'string' && /^ww_[0-9a-f]{24}$/.test(v);
  }

  function safePageUrl() {
    try {
      return w.location.origin + w.location.pathname;
    } catch (e) {
      return '';
    }
  }

  function applyPosition() {
    if (!state.host) return;
    state.host.style.position = 'fixed';
    state.host.style.pointerEvents = 'none';
    state.host.style.top = '';
    state.host.style.width = '';
    state.host.style.height = '';
    state.host.style.bottom = '20px';
    state.host.style.zIndex = '2147483000';
    if (state.position === 'bottom-left') {
      state.host.style.left = '20px';
      state.host.style.right = 'auto';
    } else {
      state.host.style.right = '20px';
      state.host.style.left = 'auto';
    }
  }

  function syncHostLayout() {
    if (!state.host) return;
    state.host.style.pointerEvents = 'none';
    var mobileOpen = state.isOpen && isMobileViewport();
    if (mobileOpen) {
      if (state.savedDocOverflow === null && d.documentElement) {
        state.savedDocOverflow = d.documentElement.style.overflow || '';
        d.documentElement.style.overflow = 'hidden';
      }
      state.host.style.position = 'fixed';
      state.host.style.left = '0';
      state.host.style.right = '0';
      state.host.style.bottom = '0';
      state.host.style.width = '100%';
      state.host.style.zIndex = '2147483000';
      if (w.visualViewport) {
        state.host.style.top = Math.round(w.visualViewport.offsetTop) + 'px';
        state.host.style.height = Math.round(w.visualViewport.height) + 'px';
      } else {
        state.host.style.top = '0';
        state.host.style.height = '100%';
      }
      if (state.wrap) state.wrap.classList.add('mobile-open');
    } else {
      if (state.savedDocOverflow !== null && d.documentElement) {
        d.documentElement.style.overflow = state.savedDocOverflow;
        state.savedDocOverflow = null;
      }
      applyPosition();
      if (state.wrap) state.wrap.classList.remove('mobile-open');
    }
    if (state.wrap) {
      if (state.iframeReady) state.wrap.classList.add('iframe-ready');
      else state.wrap.classList.remove('iframe-ready');
    }
  }

  function applyThemeChrome() {
    var dark = resolveIsDark();
    if (state.panel) {
      state.panel.style.background = dark ? '#111214' : '#ffffff';
      state.panel.style.borderColor = dark ? 'rgba(255,255,255,.10)' : 'rgba(15,23,42,.08)';
      state.panel.style.color = dark ? 'rgba(255,255,255,.72)' : 'rgba(17,18,20,.6)';
    }
    if (state.iframe) {
      state.iframe.style.background = dark ? '#111214' : '#ffffff';
    }
    if (state.button) {
      // Neutral Intercom Fin-style launcher: crisp white on dark UI, ink on light UI.
      if (dark) {
        state.button.style.background = '#ffffff';
        state.button.style.color = '#111214';
      } else {
        state.button.style.background = '#111214';
        state.button.style.color = '#ffffff';
      }
    }
    if (state.unreadDot) {
      state.unreadDot.style.borderColor = dark ? '#111214' : '#ffffff';
    }
  }

  function applyUnreadDot() {
    if (!state.unreadDot) return;
    state.unreadDot.style.display = state.unreadCount > 0 && !state.isOpen ? 'block' : 'none';
  }

  function ensureMount() {
    if (state.host || !validPk(state.publicKey)) return;
    var host = d.createElement('div');
    host.id = 'arcops-widget-host';
    state.host = host;
    applyPosition();
    var shadow = host.attachShadow({ mode: 'open' });

    var style = d.createElement('style');
    style.textContent =
      ':host{all:initial;pointer-events:none;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}' +
      '.wrap{display:flex;flex-direction:column;align-items:flex-end;gap:14px;pointer-events:none}' +
      '.wrap.left{align-items:flex-start}' +
      '.panel{position:relative;pointer-events:none;opacity:0;visibility:hidden;transform:translateY(10px) scale(.97);' +
      'transform-origin:bottom right;width:min(392px,calc(100vw - 32px));' +
      'height:min(640px,calc(100vh - 104px));border:1px solid rgba(15,23,42,.08);' +
      'border-radius:18px;overflow:hidden;background:#fff;color:rgba(17,18,20,.6);' +
      'box-shadow:0 24px 64px rgba(0,0,0,.28),0 4px 16px rgba(0,0,0,.12);' +
      'transition:opacity 180ms cubic-bezier(.16,1,.3,1),transform 180ms cubic-bezier(.16,1,.3,1),visibility 180ms}' +
      '.wrap.left .panel{transform-origin:bottom left}' +
      '.panel.open{pointer-events:auto;opacity:1;visibility:visible;transform:translateY(0) scale(1)}' +
      '.panel:not(.mounted){display:none}' +
      '.wrap:not(.iframe-ready) .panel.open::after{content:"";position:absolute;top:50%;left:50%;' +
      'width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:9999px;' +
      'border:2px solid currentColor;border-right-color:transparent;opacity:.55;' +
      'pointer-events:none;animation:arcops-ww-spin .65s linear infinite}' +
      '@keyframes arcops-ww-spin{to{transform:rotate(360deg)}}' +
      'iframe{width:100%;height:100%;max-width:100%;max-height:100%;border:0;display:block;background:#fff}' +
      '.btn{pointer-events:auto;position:relative;width:54px;height:54px;border-radius:9999px;border:0;' +
      'cursor:pointer;display:flex;align-items:center;justify-content:center;color:#fff;background:#111214;' +
      'box-shadow:0 10px 28px rgba(0,0,0,.22),0 2px 8px rgba(0,0,0,.12);' +
      'transition:transform 160ms cubic-bezier(.16,1,.3,1),box-shadow 160ms ease,background-color 160ms ease,color 160ms ease}' +
      '.btn:hover{transform:translateY(-2px) scale(1.03);box-shadow:0 14px 34px rgba(0,0,0,.26),0 4px 12px rgba(0,0,0,.14)}' +
      '.btn:active{transform:translateY(0) scale(.96)}' +
      '.btn:focus-visible{outline:2px solid #2563eb;outline-offset:3px}' +
      '.mobile-close{display:none;pointer-events:auto;position:fixed;top:calc(12px + env(safe-area-inset-top,0px));' +
      'right:12px;z-index:2;width:40px;height:40px;border-radius:9999px;border:1px solid rgba(128,128,128,.28);' +
      'background:rgba(17,18,20,.88);color:#fff;cursor:pointer;align-items:center;justify-content:center;' +
      'box-shadow:0 4px 14px rgba(0,0,0,.25)}' +
      '.unread{display:none;position:absolute;top:1px;right:1px;width:12px;height:12px;border-radius:9999px;' +
      'background:#ef4444;border:2px solid #fff}' +
      '.ico{position:absolute;display:flex;align-items:center;justify-content:center;' +
      'transition:opacity 160ms ease,transform 180ms cubic-bezier(.16,1,.3,1)}' +
      '.ico-chat{opacity:1;transform:rotate(0deg) scale(1)}' +
      '.ico-close{opacity:0;transform:rotate(-45deg) scale(.75)}' +
      '.btn.is-open .ico-chat{opacity:0;transform:rotate(45deg) scale(.75)}' +
      '.btn.is-open .ico-close{opacity:1;transform:rotate(0deg) scale(1)}' +
      '@media (max-width:520px){' +
      '.wrap.mobile-open{position:fixed;inset:0;width:100%;height:100%;gap:0;align-items:stretch}' +
      '.panel.open{position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;' +
      'border-radius:0;border:0;box-shadow:none;transform:none;transition:opacity 160ms ease}' +
      '.wrap.mobile-open:not(.iframe-ready) .mobile-close{display:flex}' +
      '.btn.is-open{display:none}' +
      '}';
    shadow.appendChild(style);

    var wrap = d.createElement('div');
    wrap.className = 'wrap' + (state.position === 'bottom-left' ? ' left' : '');

    var panel = d.createElement('div');
    panel.className = 'panel';

    var btn = d.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.setAttribute('aria-label', 'Open support chat');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML =
      '<span class="ico ico-chat" aria-hidden="true">' +
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M12 3C6.477 3 2 6.805 2 11.5c0 1.987.804 3.816 2.15 5.263-.21 1.41-.82 2.742-1.694 3.74a.5.5 0 0 0 .375.832c2.104 0 4.027-.71 5.442-1.62A11.4 11.4 0 0 0 12 20c5.523 0 10-3.806 10-8.5S17.523 3 12 3z"></path></svg>' +
      '</span>' +
      '<span class="ico ico-close" aria-hidden="true">' +
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polyline points="6 9 12 15 18 9"></polyline></svg>' +
      '</span>';

    var unreadDot = d.createElement('span');
    unreadDot.className = 'unread';
    unreadDot.setAttribute('aria-hidden', 'true');
    btn.appendChild(unreadDot);

    btn.addEventListener('pointerenter', ensureIframe);
    btn.addEventListener('focus', ensureIframe);
    btn.addEventListener('click', function () {
      if (state.isOpen) close();
      else open();
    });

    var mobileCloseBtn = d.createElement('button');
    mobileCloseBtn.type = 'button';
    mobileCloseBtn.className = 'mobile-close';
    mobileCloseBtn.setAttribute('aria-label', 'Close support chat');
    mobileCloseBtn.innerHTML =
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    mobileCloseBtn.addEventListener('click', close);

    wrap.appendChild(mobileCloseBtn);
    wrap.appendChild(panel);
    wrap.appendChild(btn);
    shadow.appendChild(wrap);
    (d.body || d.documentElement).appendChild(host);

    state.host = host;
    state.shadow = shadow;
    state.panel = panel;
    state.button = btn;
    state.unreadDot = unreadDot;
    state.wrap = wrap;
    state.style = style;
    syncHostLayout();
    applyThemeChrome();
    applyUnreadDot();
  }

  function ensureIframe() {
    ensureMount();
    if (state.iframe || !state.panel || !validPk(state.publicKey)) return;
    var iframe = d.createElement('iframe');
    iframe.title = 'Support';
    iframe.setAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox',
    );
    iframe.src = widgetOrigin + '/widget/frame?pk=' + encodeURIComponent(state.publicKey);
    state.panel.appendChild(iframe);
    state.iframe = iframe;
    state.iframeReady = false;
    state.authSentKey = null;
    applyThemeChrome();
  }

  function postToIframe(msg) {
    if (!state.iframe || !state.iframe.contentWindow) return;
    state.iframe.contentWindow.postMessage(msg, widgetOrigin);
  }

  function setTheme(appearance) {
    if (appearance !== 'dark' && appearance !== 'light' && appearance !== 'auto') return;
    state.appearance = appearance;
    state.themeOverride = true;
    applyThemeChrome();
    if (state.iframeReady) {
      postToIframe({ type: 'arcops:widget:theme', appearance: state.appearance });
    }
  }

  function sendAuthIfNeeded() {
    if (!state.iframeReady || !state.auth) return;
    if (state.authSentKey === state.authKey) return;
    if (state.authRejectedKey === state.authKey || !isAuthTimestampFresh(state.auth)) {
      notifyHostAuthExpired();
      return;
    }
    state.authSentKey = state.authKey;
    postToIframe({
      type: 'arcops:widget:auth',
      payload: {
        userId: state.auth.userId,
        email: state.auth.email || '',
        name: state.auth.name || '',
        ts: state.auth.ts,
        sig: state.auth.sig,
        pageUrl: safePageUrl(),
      },
    });
  }

  function open() {
    ensureIframe();
    if (!state.panel) return;
    state.isOpen = true;
    state.unreadCount = 0;
    applyUnreadDot();
    state.panel.className = 'panel mounted';
    void state.panel.offsetWidth;
    state.panel.className = 'panel mounted open';
    if (state.button) {
      state.button.className = 'btn is-open';
      state.button.setAttribute('aria-label', 'Close support chat');
      state.button.setAttribute('aria-expanded', 'true');
    }
    syncHostLayout();
    postToIframe({ type: 'arcops:widget:visibility', open: true });
    sendAuthIfNeeded();
  }

  function close() {
    state.isOpen = false;
    if (state.panel) {
      var hasMounted = state.panel.className.indexOf('mounted') !== -1;
      state.panel.className = hasMounted ? 'panel mounted' : 'panel';
    }
    if (state.button) {
      state.button.className = 'btn';
      state.button.setAttribute('aria-label', 'Open support chat');
      state.button.setAttribute('aria-expanded', 'false');
    }
    syncHostLayout();
    applyUnreadDot();
    postToIframe({ type: 'arcops:widget:visibility', open: false });
  }

  function reset() {
    postToIframe({ type: 'arcops:widget:reset' });
    state.auth = null;
    state.authKey = null;
    state.authSentKey = null;
    state.authRejectedKey = null;
    state.unreadCount = 0;
    state.iframeReady = false;
    applyUnreadDot();
    close();
    if (state.iframe && state.iframe.parentNode) {
      state.iframe.parentNode.removeChild(state.iframe);
    }
    state.iframe = null;
  }

  function init(opts) {
    if (!opts || typeof opts !== 'object') return;
    if (typeof opts.publicKey === 'string' && validPk(opts.publicKey)) {
      state.publicKey = opts.publicKey;
    }
    if (typeof opts.onAuthExpired === 'function') {
      state.onAuthExpired = opts.onAuthExpired;
    }
    if (opts.position === 'bottom-left' || opts.position === 'bottom-right') {
      state.position = opts.position;
      if (state.wrap) {
        state.wrap.className =
          'wrap' +
          (state.position === 'bottom-left' ? ' left' : '') +
          (state.isOpen && isMobileViewport() ? ' mobile-open' : '');
      }
      syncHostLayout();
    }
    ensureMount();
  }

  function onAuthExpired(fn) {
    state.onAuthExpired = typeof fn === 'function' ? fn : null;
  }

  function identify(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (!payload.userId || !payload.ts || !payload.sig) return;
    var nextAuth = {
      userId: String(payload.userId),
      email: payload.email ? String(payload.email) : '',
      name: payload.name ? String(payload.name) : '',
      ts: payload.ts,
      sig: String(payload.sig),
    };
    var nextKey =
      nextAuth.userId +
      '\n' +
      nextAuth.email +
      '\n' +
      nextAuth.name +
      '\n' +
      String(nextAuth.ts) +
      '\n' +
      nextAuth.sig;
    var prevUserId = state.auth ? state.auth.userId : null;
    state.auth = nextAuth;
    state.authKey = nextKey;
    state.authRejectedKey = null;
    if (prevUserId && prevUserId !== nextAuth.userId) {
      state.authSentKey = null;
      state.unreadCount = 0;
      applyUnreadDot();
      if (state.iframeReady) {
        postToIframe({ type: 'arcops:widget:reset' });
      }
    }
    if (payload.lazy !== true) {
      ensureIframe();
    }
    if (state.iframeReady) {
      postToIframe({ type: 'arcops:widget:auth_intent', hasAuth: true });
    }
    sendAuthIfNeeded();
  }

  w.addEventListener('message', function (event) {
    if (event.origin !== widgetOrigin) return;
    if (!state.iframe || event.source !== state.iframe.contentWindow) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'arcops:widget:ready') {
      state.iframeReady = true;
      syncHostLayout();
      if (data.theme && typeof data.theme === 'object') {
        if (
          typeof data.theme.accentColor === 'string' &&
          /^#[0-9a-fA-F]{6}$/.test(data.theme.accentColor)
        ) {
          state.accentColor = data.theme.accentColor;
        }
        if (
          !state.themeOverride &&
          (data.theme.appearance === 'dark' ||
            data.theme.appearance === 'light' ||
            data.theme.appearance === 'auto')
        ) {
          state.appearance = data.theme.appearance;
        }
        if (data.theme.position === 'bottom-left' || data.theme.position === 'bottom-right') {
          state.position = data.theme.position;
          if (state.wrap) {
            state.wrap.className =
              'wrap' +
              (state.position === 'bottom-left' ? ' left' : '') +
              (state.isOpen && isMobileViewport() ? ' mobile-open' : '');
          }
          syncHostLayout();
        }
        applyThemeChrome();
      }
      if (state.themeOverride) {
        postToIframe({ type: 'arcops:widget:theme', appearance: state.appearance });
      }
      if (state.auth) {
        postToIframe({ type: 'arcops:widget:auth_intent', hasAuth: true });
      }
      sendAuthIfNeeded();
      postToIframe({ type: 'arcops:widget:visibility', open: state.isOpen });
    } else if (data.type === 'arcops:widget:unread') {
      var n = Number(data.count);
      state.unreadCount = isFinite(n) && n > 0 ? Math.floor(n) : 0;
      applyUnreadDot();
    } else if (data.type === 'arcops:widget:auth_needed') {
      if (state.authSentKey) state.authRejectedKey = state.authSentKey;
      state.authSentKey = null;
      if (
        state.auth &&
        state.authKey !== state.authRejectedKey &&
        isAuthTimestampFresh(state.auth)
      ) {
        sendAuthIfNeeded();
      } else {
        notifyHostAuthExpired();
      }
    } else if (data.type === 'arcops:widget:close') {
      close();
    }
  });

  if (w.matchMedia) {
    try {
      var mq = w.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) {
        mq.addEventListener('change', applyThemeChrome);
      }
    } catch (e) {}
  }

  w.addEventListener('resize', syncHostLayout);
  if (w.visualViewport) {
    try {
      w.visualViewport.addEventListener('resize', syncHostLayout);
      w.visualViewport.addEventListener('scroll', syncHostLayout);
    } catch (e) {}
  }

  var cmds = {
    init: init,
    identify: identify,
    open: open,
    close: close,
    reset: reset,
    setTheme: setTheme,
    onAuthExpired: onAuthExpired,
  };
  var prev = w.arcopsWidget && Array.isArray(w.arcopsWidget.q) ? w.arcopsWidget.q.slice() : [];
  function api(cmd, arg) {
    var fn = cmds[cmd];
    if (typeof fn === 'function') fn(arg);
  }
  w.arcopsWidget = api;

  if (validPk(state.publicKey)) ensureMount();
  for (var i = 0; i < prev.length; i++) {
    var entry = prev[i];
    if (entry && entry[0]) api(entry[0], entry[1]);
  }
})();
