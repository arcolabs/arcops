(function () {
  'use strict';

  var configEl = document.getElementById('ww-config');
  var rootEl = document.getElementById('ww-root');
  if (!configEl || !rootEl) return;

  var config;
  try {
    config = JSON.parse(configEl.textContent || '{}');
  } catch (e) {
    return;
  }

  var allowedOrigins = Array.isArray(config.allowedOrigins) ? config.allowedOrigins : [];
  var theme = config.theme && typeof config.theme === 'object' ? config.theme : {};
  var logoUrl = typeof config.logoUrl === 'string' && config.logoUrl ? config.logoUrl : '';
  var maxAttachmentBytes = Number(config.maxAttachmentBytes) || 10485760;
  var allowGuest = config.allowGuest === true;
  var guestStorageKey = 'arcops_ww_guest_' + String(config.publicKey || '');
  var accentColor =
    typeof theme.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(theme.accentColor)
      ? theme.accentColor
      : '#2563eb';
  var appearance =
    theme.appearance === 'dark' || theme.appearance === 'light' || theme.appearance === 'auto'
      ? theme.appearance
      : 'auto';
  var hideBranding = theme.hideBranding === true;

  function renderPoweredBy(extraClass) {
    if (hideBranding) return null;
    var wrap = el('div', 'ww-powered' + (extraClass ? ' ' + extraClass : ''));
    var link = document.createElement('a');
    link.className = 'ww-powered-link';
    link.href = 'https://arcops.cc/?utm_source=widget&utm_medium=powered_by';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Powered by Arcops';
    wrap.appendChild(link);
    return wrap;
  }

  function accentForeground(hex) {
    var r = parseInt(hex.slice(1, 3), 16) / 255;
    var g = parseInt(hex.slice(3, 5), 16) / 255;
    var b = parseInt(hex.slice(5, 7), 16) / 255;
    var toLin = function (c) {
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    var lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
    return lum > 0.52 ? '#111214' : '#ffffff';
  }

  function applyAppearance() {
    var isDark = false;
    if (appearance === 'dark') {
      isDark = true;
    } else if (appearance === 'auto') {
      try {
        isDark = Boolean(
          window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches,
        );
      } catch (e) {
        isDark = false;
      }
    }
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  }

  function setAppearance(next) {
    if (next !== 'dark' && next !== 'light' && next !== 'auto') return;
    if (appearance === next) return;
    appearance = next;
    applyAppearance();
  }

  applyAppearance();
  document.documentElement.style.setProperty('--ww-accent', accentColor);
  document.documentElement.style.setProperty('--ww-accent-fg', accentForeground(accentColor));
  if (window.matchMedia) {
    try {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) {
        mq.addEventListener('change', function () {
          if (appearance === 'auto') applyAppearance();
        });
      }
    } catch (e) {}
  }

  // Verified session token stays memory-only (NEVER localStorage, NEVER cookies, NEVER query string).
  // Only the opaque server-signed guestToken is persisted for guest continuity (with memory fallback).
  var sessionToken = null;
  var currentIdentityKey = null;
  var isGuest = false;
  var guestId = null;
  var guestTokenMemory = null;
  var guestEmail = '';
  var guestInitTimer = null;
  var guestSessionLoading = false;
  var guestAutoRetryAttempted = false;
  var verifiedAutoRefreshAttempted = false;
  var verifiedAuthIntended = false;
  var verifiedAuthReceived = false;
  var lastAuthPayload = null;
  var authGeneration = 0;
  var activeFetchControllers = [];
  var parentOrigin = null;
  var pageUrl = '';
  var view = 'home'; // 'home' | 'list' | 'compose' | 'thread'
  var lastTab = 'home'; // 'home' | 'list'
  var threads = [];
  var activeThread = null;
  var loading = false;
  var errorText = '';
  var panelOpen = false;
  var unreadCount = 0;
  var sseAbort = null;
  var pollTimer = null;
  var pollDelayMs = 60000;
  var activeBlobUrls = [];
  var composerBlobUrls = [];
  var seenThreadAt = {};
  var unreadThreadIds = {};
  var pendingOutgoing = null;
  var lightboxSrc = null;
  var logoFailed = false;
  var logoBlobUrl = null;
  var logoSurface = 'glass';

  function applyLogoSurfaceClass(box) {
    box.classList.remove('logo-fullbleed', 'logo-glass', 'logo-light-plate');
    box.classList.add('logo-' + logoSurface);
  }

  function classifyLogoSurface(src) {
    try {
      var probe = new Image();
      probe.onload = function () {
        try {
          var size = 32;
          var canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          var ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.clearRect(0, 0, size, size);
          ctx.drawImage(probe, 0, 0, size, size);
          var data = ctx.getImageData(0, 0, size, size).data;
          var corners = [
            [1, 1],
            [size - 2, 1],
            [1, size - 2],
            [size - 2, size - 2],
          ];
          var opaqueCorners = 0;
          for (var c = 0; c < corners.length; c++) {
            var cIdx = (corners[c][1] * size + corners[c][0]) * 4;
            if (data[cIdx + 3] >= 220) opaqueCorners++;
          }
          if (opaqueCorners >= 3) {
            logoSurface = 'fullbleed';
          } else {
            var lumSum = 0;
            var opaqueCount = 0;
            for (var p = 0; p < data.length; p += 4) {
              var a = data[p + 3];
              if (a < 40) continue;
              var lum = (0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2]) / 255;
              lumSum += lum;
              opaqueCount++;
            }
            logoSurface = opaqueCount > 0 && lumSum / opaqueCount < 0.28 ? 'light-plate' : 'glass';
          }
          applyLoadedLogoToDom();
        } catch (e) {
          logoSurface = 'glass';
        }
      };
      probe.src = src;
    } catch (e) {
      logoSurface = 'glass';
    }
  }

  function applyLoadedLogoToDom() {
    if (!logoBlobUrl) return;
    var nodes = document.querySelectorAll('.ww-logo');
    for (var i = 0; i < nodes.length; i++) {
      var box = nodes[i];
      if (box.querySelector('img')) {
        box.classList.add('has-img');
        applyLogoSurfaceClass(box);
        continue;
      }
      box.textContent = '';
      box.classList.add('has-img');
      applyLogoSurfaceClass(box);
      var img = document.createElement('img');
      img.src = logoBlobUrl;
      img.alt = '';
      box.appendChild(img);
    }
  }

  function preloadLogo() {
    if (!logoUrl || logoBlobUrl || logoFailed) return;
    fetch(logoUrl, { credentials: 'omit' })
      .then(function (res) {
        if (!res.ok) throw new Error('logo_unavailable');
        return res.blob();
      })
      .then(function (blob) {
        if (!blob || !blob.type || blob.type.indexOf('image/') !== 0) {
          logoFailed = true;
          return;
        }
        logoBlobUrl = URL.createObjectURL(blob);
        classifyLogoSurface(logoBlobUrl);
        applyLoadedLogoToDom();
      })
      .catch(function () {
        logoFailed = true;
      });
  }

  function readStoredGuestToken() {
    try {
      var v = window.localStorage.getItem(guestStorageKey);
      return typeof v === 'string' && v ? v : guestTokenMemory;
    } catch (e) {
      return guestTokenMemory;
    }
  }

  function writeStoredGuestToken(token) {
    guestTokenMemory = typeof token === 'string' && token ? token : null;
    try {
      if (guestTokenMemory) window.localStorage.setItem(guestStorageKey, guestTokenMemory);
      else window.localStorage.removeItem(guestStorageKey);
    } catch (e) {}
  }

  function clearGuestInitTimer() {
    if (guestInitTimer) {
      clearTimeout(guestInitTimer);
      guestInitTimer = null;
    }
  }

  function isValidEmail(raw) {
    var s = String(raw || '').trim();
    if (!s || s.length > 254) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  }

  // Draft preservation across silent SSE/polling refreshes.
  var composeDraft = { email: '', body: '', files: [] };
  var replyDrafts = {}; // threadId -> { body: string, files: File[] }

  function getReplyDraft(threadId) {
    var key = String(threadId);
    if (!replyDrafts[key]) replyDrafts[key] = { body: '', files: [] };
    return replyDrafts[key];
  }

  function revokeBlobs() {
    for (var i = 0; i < activeBlobUrls.length; i++) {
      try {
        URL.revokeObjectURL(activeBlobUrls[i]);
      } catch (e) {}
    }
    activeBlobUrls = [];
  }

  function revokeComposerBlobs() {
    for (var i = 0; i < composerBlobUrls.length; i++) {
      try {
        URL.revokeObjectURL(composerBlobUrls[i]);
      } catch (e) {}
    }
    composerBlobUrls = [];
  }

  function isThreadUnread(t) {
    if (!t || !t.id) return false;
    var key = String(t.id);
    if (unreadThreadIds[key]) return true;
    return t.latestDirection === 'outbound' && seenThreadAt[key] !== t.lastMessageAt;
  }

  function markThreadSeen(t) {
    if (!t || !t.id) return;
    var key = String(t.id);
    delete unreadThreadIds[key];
    if (t.lastMessageAt) seenThreadAt[key] = t.lastMessageAt;
  }

  function countUnreadThreads() {
    var total = 0;
    for (var i = 0; i < threads.length; i++) {
      if (isThreadUnread(threads[i])) total += 1;
    }
    return total;
  }

  function abortInFlightRequests() {
    for (var i = 0; i < activeFetchControllers.length; i++) {
      try {
        activeFetchControllers[i].abort();
      } catch (e) {}
    }
    activeFetchControllers = [];
  }

  function trackController(controller) {
    activeFetchControllers.push(controller);
    return function release() {
      var idx = activeFetchControllers.indexOf(controller);
      if (idx !== -1) activeFetchControllers.splice(idx, 1);
    };
  }

  function notifyUnread() {
    if (!parentOrigin) return;
    try {
      window.parent.postMessage({ type: 'arcops:widget:unread', count: unreadCount }, parentOrigin);
    } catch (e) {}
  }

  function clearSessionState(keepError) {
    authGeneration += 1;
    abortInFlightRequests();
    stopSse();
    stopPolling();
    revokeBlobs();
    revokeComposerBlobs();
    sessionToken = null;
    currentIdentityKey = null;
    isGuest = false;
    guestId = null;
    guestSessionLoading = false;
    threads = [];
    activeThread = null;
    seenThreadAt = {};
    unreadThreadIds = {};
    pendingOutgoing = null;
    lightboxSrc = null;
    unreadCount = 0;
    view = 'home';
    lastTab = 'home';
    loading = false;
    composeDraft = { email: guestEmail, body: '', files: [] };
    replyDrafts = {};
    notifyUnread();
    if (!keepError) errorText = '';
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgIcon(name, size) {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('width', String(size || 16));
    s.setAttribute('height', String(size || 16));
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    var add = function (tag, attrs) {
      var node = document.createElementNS(ns, tag);
      for (var k in attrs) node.setAttribute(k, attrs[k]);
      s.appendChild(node);
    };
    if (name === 'close') {
      add('line', { x1: '18', y1: '6', x2: '6', y2: '18' });
      add('line', { x1: '6', y1: '6', x2: '18', y2: '18' });
    } else if (name === 'back') {
      add('polyline', { points: '15 18 9 12 15 6' });
    } else if (name === 'send-arrow') {
      add('line', { x1: '12', y1: '19', x2: '12', y2: '5' });
      add('polyline', { points: '6 11 12 5 18 11' });
    } else if (name === 'paperclip') {
      add('path', {
        d: 'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
      });
    } else if (name === 'help-bubble') {
      add('path', {
        d: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z',
      });
    } else if (name === 'lock') {
      add('rect', { x: '3', y: '11', width: '18', height: '11', rx: '2', ry: '2' });
      add('path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' });
    } else if (name === 'home') {
      add('path', { d: 'M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1z' });
    } else if (name === 'messages') {
      add('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' });
    } else if (name === 'send-plane') {
      add('line', { x1: '22', y1: '2', x2: '11', y2: '13' });
      add('polygon', { points: '22 2 15 22 11 13 2 9 22 2' });
    }
    return s;
  }

  function brandInitial(label) {
    var trimmed = String(label || 'S').trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() : 'S';
  }

  // Real same-origin product logo (fetched once as blob to survive strict CSP/proxy headers)
  // with graceful monogram fallback.
  function renderLogo(sizeClass, label) {
    var box = el('span', 'ww-logo ' + sizeClass);
    box.setAttribute('aria-hidden', 'true');
    if (logoBlobUrl && !logoFailed) {
      box.classList.add('has-img');
      applyLogoSurfaceClass(box);
      var img = document.createElement('img');
      img.src = logoBlobUrl;
      img.alt = '';
      img.addEventListener('error', function () {
        logoFailed = true;
        box.classList.remove('has-img', 'logo-fullbleed', 'logo-glass', 'logo-light-plate');
        if (img.parentNode) img.parentNode.removeChild(img);
        box.textContent = brandInitial(label);
      });
      box.appendChild(img);
    } else {
      box.textContent = brandInitial(label);
    }
    return box;
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    try {
      var d = new Date(iso);
      var diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
      if (diffSec < 45) return 'Just now';
      if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm ago';
      if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h ago';
      if (diffSec < 604800) return Math.floor(diffSec / 86400) + 'd ago';
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch (e) {
      return '';
    }
  }

  function appendFiles(targetList, incomingFiles) {
    var list = targetList.slice();
    for (var i = 0; i < incomingFiles.length; i++) {
      var f = incomingFiles[i];
      if (!f) continue;
      if (f.size > maxAttachmentBytes) {
        errorText = f.name + ' exceeds ' + formatBytes(maxAttachmentBytes) + ' limit.';
        continue;
      }
      if (list.length >= 3) break;
      list.push(f);
    }
    return list;
  }

  function extractPastedImages(event) {
    var cd = event.clipboardData;
    if (!cd || !cd.items) return [];
    var files = [];
    for (var i = 0; i < cd.items.length; i++) {
      var item = cd.items[i];
      if (item.kind === 'file') {
        var f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    return files;
  }

  function autoSizeTextarea(ta) {
    ta.style.height = 'auto';
    var next = Math.min(ta.scrollHeight, 132);
    ta.style.height = (next > 24 ? next : 24) + 'px';
  }

  // Plain-text renderer with safe https:// auto-links (zero innerHTML / XSS).
  function appendSafeTextWithLinks(parent, text) {
    var source = String(text || '');
    var urlRe = /https:\/\/[^\s<>()"']+/g;
    var last = 0;
    var m;
    while ((m = urlRe.exec(source)) !== null) {
      if (m.index > last) {
        parent.appendChild(document.createTextNode(source.slice(last, m.index)));
      }
      var href = m[0].replace(/[.,;:!?)]+$/, '');
      var trailing = m[0].slice(href.length);
      var a = document.createElement('a');
      a.href = href;
      a.textContent = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer nofollow';
      parent.appendChild(a);
      if (trailing) parent.appendChild(document.createTextNode(trailing));
      last = m.index + m[0].length;
    }
    if (last < source.length) {
      parent.appendChild(document.createTextNode(source.slice(last)));
    }
  }

  function authHeaders(extra) {
    var h = extra ? Object.assign({}, extra) : {};
    if (sessionToken) h.Authorization = 'Bearer ' + sessionToken;
    return h;
  }

  function isAuthPayloadFresh(payload) {
    if (!payload) return false;
    var ts = Number(payload.ts);
    if (!isFinite(ts) || ts <= 0) return false;
    var nowSec = Math.floor(Date.now() / 1000);
    return Math.abs(nowSec - ts) <= 240;
  }

  function requestVerifiedAuthRefresh() {
    if (verifiedAutoRefreshAttempted) {
      errorText = 'Session expired. Please try again.';
      render();
      return;
    }
    verifiedAutoRefreshAttempted = true;
    errorText = 'Session expired. Reconnecting...';
    render();
    if (parentOrigin) {
      window.parent.postMessage({ type: 'arcops:widget:auth_needed' }, parentOrigin);
    }
  }

  function requestGuestSessionRefresh() {
    if (guestAutoRetryAttempted || !allowGuest || verifiedAuthReceived || verifiedAuthIntended) {
      errorText = 'Session expired. Please try again.';
      render();
      return;
    }
    guestAutoRetryAttempted = true;
    startGuestSession();
  }

  function retryVerifiedAuth() {
    verifiedAutoRefreshAttempted = false;
    errorText = '';
    if (lastAuthPayload && isAuthPayloadFresh(lastAuthPayload)) {
      exchangeSession(lastAuthPayload);
      return;
    }
    render();
    if (parentOrigin) {
      window.parent.postMessage({ type: 'arcops:widget:auth_needed' }, parentOrigin);
    }
  }

  function apiFetch(url, opts, gen) {
    var options = opts ? Object.assign({}, opts) : {};
    options.headers = authHeaders(options.headers);
    options.credentials = 'omit';
    var controller = new AbortController();
    options.signal = controller.signal;
    var release = trackController(controller);
    return fetch(url, options)
      .then(function (res) {
        if (res.status === 401 && gen === authGeneration && sessionToken) {
          var wasGuest = isGuest;
          clearSessionState(true);
          if (wasGuest) {
            requestGuestSessionRefresh();
          } else {
            requestVerifiedAuthRefresh();
          }
        }
        return res;
      })
      .finally(release);
  }

  function fetchBlobUrl(attUrl, inline, gen) {
    var target = inline ? attUrl + '?inline=1' : attUrl;
    return apiFetch(target, {}, gen).then(function (res) {
      if (!res.ok) throw new Error('attachment_failed');
      return res.blob().then(function (blob) {
        if (gen !== authGeneration) throw new Error('stale');
        var objUrl = URL.createObjectURL(blob);
        activeBlobUrls.push(objUrl);
        return objUrl;
      });
    });
  }

  function stopSse() {
    if (sseAbort) {
      sseAbort.abort();
      sseAbort = null;
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll() {
    stopPolling();
    if (!sessionToken || document.visibilityState === 'hidden') return;
    var gen = authGeneration;
    pollTimer = setTimeout(function () {
      if (gen !== authGeneration || !sessionToken || document.visibilityState === 'hidden') return;
      loadThreads(true)
        .then(function () {
          if (gen !== authGeneration) return;
          pollDelayMs = 60000;
          if (activeThread && view === 'thread') return loadThread(activeThread.id, true);
        })
        .catch(function () {
          pollDelayMs = Math.min(pollDelayMs * 2, 300000);
        })
        .finally(function () {
          if (gen === authGeneration && !sseAbort) schedulePoll();
        });
    }, pollDelayMs);
  }

  function startSse() {
    if (!sessionToken || document.visibilityState === 'hidden' || sseAbort) return;
    var gen = authGeneration;
    var controller = new AbortController();
    sseAbort = controller;
    fetch('/api/widget/events', {
      method: 'GET',
      headers: authHeaders({ Accept: 'text/event-stream' }),
      credentials: 'omit',
      signal: controller.signal,
    })
      .then(function (res) {
        if (gen !== authGeneration) throw new Error('stale');
        if (!res.ok || !res.body) throw new Error('sse_unavailable');
        pollDelayMs = 60000;
        stopPolling();
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = '';
        function pump() {
          return reader.read().then(function (chunk) {
            if (gen !== authGeneration) throw new Error('stale');
            if (chunk.done) throw new Error('sse_closed');
            buf += decoder.decode(chunk.value, { stream: true });
            var idx;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              var block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              var lines = block.split('\n');
              for (var i = 0; i < lines.length; i++) {
                var line = lines[i];
                if (line.indexOf('data: ') === 0) {
                  try {
                    var evt = JSON.parse(line.slice(6));
                    if (
                      evt &&
                      (evt.code === 'widget_disabled' ||
                        evt.code === 'widget_session_revoked' ||
                        evt.code === 'widget_session_expired')
                    ) {
                      var shouldRenew =
                        evt.code === 'widget_session_revoked' ||
                        evt.code === 'widget_session_expired';
                      var wasGuestSse = isGuest;
                      clearSessionState(true);
                      if (!shouldRenew) {
                        errorText = 'Support widget is unavailable.';
                        render();
                        return;
                      }
                      if (wasGuestSse) {
                        requestGuestSessionRefresh();
                      } else {
                        requestVerifiedAuthRefresh();
                      }
                      return;
                    }
                    if (evt && evt.threadId) {
                      var isSupportReply = evt.direction !== 'inbound';
                      var sameActiveThread =
                        view === 'thread' && activeThread && activeThread.id === evt.threadId;
                      var viewingThisThread = panelOpen && sameActiveThread;
                      if (sameActiveThread) {
                        loadThread(activeThread.id, true);
                      }
                      if (!viewingThisThread && isSupportReply) {
                        unreadThreadIds[String(evt.threadId)] = true;
                        if (!panelOpen) {
                          unreadCount += 1;
                          notifyUnread();
                        }
                      }
                      loadThreads(true);
                    }
                  } catch (e) {}
                }
              }
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function () {
        if (gen === authGeneration && sseAbort === controller) {
          sseAbort = null;
          schedulePoll();
        }
      });
  }

  function closePanel() {
    if (parentOrigin) {
      window.parent.postMessage({ type: 'arcops:widget:close' }, parentOrigin);
    }
  }

  function openLightbox(src) {
    lightboxSrc = src;
    renderLightbox();
  }

  function removeLightboxDom() {
    var existing = document.getElementById('ww-lightbox');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  }

  function closeLightbox() {
    lightboxSrc = null;
    removeLightboxDom();
  }

  function renderLightbox() {
    removeLightboxDom();
    if (!lightboxSrc) return;
    var overlay = el('div', 'ww-lightbox');
    overlay.id = 'ww-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Image preview');

    var img = el('img', '');
    img.src = lightboxSrc;
    img.alt = 'Preview';
    overlay.appendChild(img);

    var closeBtn = el('button', 'ww-lightbox-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close image preview');
    closeBtn.appendChild(svgIcon('close', 18));
    closeBtn.addEventListener('click', closeLightbox);
    overlay.appendChild(closeBtn);

    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeLightbox();
    });
    rootEl.appendChild(overlay);
  }

  function renderListHeader() {
    var header = el('div', 'ww-header ww-header-centered');
    header.appendChild(el('h1', 'ww-header-title', 'Messages'));
    var closeBtn = el('button', 'ww-icon-btn ww-header-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close support chat');
    closeBtn.appendChild(svgIcon('close', 18));
    closeBtn.addEventListener('click', closePanel);
    header.appendChild(closeBtn);
    return header;
  }

  function renderConversationHeader(title, subtitle, opts) {
    var options = opts || {};
    var header = el('div', 'ww-header');
    var left = el('div', 'ww-header-left');

    if (!options.hideBack) {
      var back = el('button', 'ww-icon-btn');
      back.type = 'button';
      back.setAttribute('aria-label', lastTab === 'home' ? 'Back to home' : 'Back to messages');
      back.appendChild(svgIcon('back', 19));
      back.addEventListener('click', function () {
        revokeBlobs();
        revokeComposerBlobs();
        closeLightbox();
        view = lastTab === 'list' ? 'list' : 'home';
        activeThread = null;
        errorText = '';
        render();
        loadThreads(true);
      });
      left.appendChild(back);
    }

    left.appendChild(renderLogo('ww-logo-sm', title));

    var meta = el('div', 'ww-header-meta');
    meta.appendChild(el('h1', 'ww-header-title', title));
    if (subtitle) {
      var subEl = el('div', 'ww-header-sub');
      if (options.statusDot) {
        var sDot = el(
          'span',
          'ww-status-dot' + (options.statusDot === 'closed' ? ' ww-status-dot-closed' : ''),
        );
        sDot.setAttribute('aria-hidden', 'true');
        subEl.appendChild(sDot);
      }
      subEl.appendChild(document.createTextNode(subtitle));
      meta.appendChild(subEl);
    }
    left.appendChild(meta);
    header.appendChild(left);

    var closeBtn = el('button', 'ww-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close support chat');
    closeBtn.appendChild(svgIcon('close', 18));
    closeBtn.addEventListener('click', closePanel);
    header.appendChild(closeBtn);
    return header;
  }

  function renderThreadListItems(container, brandTitle) {
    container.innerHTML = '';
    if (loading && threads.length === 0) {
      var skelList = el('div', 'ww-skeleton-list');
      skelList.setAttribute('aria-label', 'Loading conversations');
      for (var s = 0; s < 2; s++) {
        var row = el('div', 'ww-skeleton-row');
        row.appendChild(el('span', 'ww-skeleton-avatar'));
        var lines = el('div', 'ww-skeleton-lines');
        lines.appendChild(el('span', 'ww-skeleton-line short'));
        lines.appendChild(el('span', 'ww-skeleton-line long'));
        row.appendChild(lines);
        skelList.appendChild(row);
      }
      container.appendChild(skelList);
      return;
    }
    if (threads.length === 0) {
      var empty = el('div', 'ww-empty');
      empty.appendChild(renderLogo('ww-logo-md', brandTitle));
      empty.appendChild(el('div', 'ww-empty-title', brandTitle));
      empty.appendChild(
        el(
          'div',
          'ww-empty-desc',
          theme.greeting || 'How can we help? Start a conversation below.',
        ),
      );
      container.appendChild(empty);
      return;
    }

    var list = el('div', 'ww-thread-list');
    threads.forEach(function (t) {
      var unread = isThreadUnread(t);
      var isClosed = t.status === 'closed';
      var btn = el('button', 'ww-thread-item');
      btn.type = 'button';
      btn.appendChild(renderLogo('ww-logo-md', brandTitle));

      var main = el('div', 'ww-thread-main');
      var top = el('div', 'ww-thread-top');
      top.appendChild(
        el('span', 'ww-thread-subject' + (unread ? ' is-unread' : ''), t.subject || brandTitle),
      );
      top.appendChild(el('span', 'ww-thread-time', formatRelativeTime(t.lastMessageAt)));
      main.appendChild(top);

      var bottom = el('div', 'ww-thread-bottom');
      bottom.appendChild(
        el(
          'span',
          'ww-thread-snippet' + (unread ? ' is-unread' : ''),
          t.latestSnippet || 'Tap to view conversation',
        ),
      );
      if (unread) {
        var dot = el('span', 'ww-thread-dot');
        dot.setAttribute('aria-label', 'Unread reply');
        bottom.appendChild(dot);
      } else if (isClosed) {
        bottom.appendChild(el('span', 'ww-thread-resolved', 'Resolved'));
      }
      main.appendChild(bottom);

      btn.appendChild(main);
      btn.addEventListener('click', function () {
        loadThread(t.id, false);
      });
      list.appendChild(btn);
    });
    container.appendChild(list);
  }

  function renderAttachments(container, attachments, gen) {
    if (!Array.isArray(attachments) || attachments.length === 0) return;
    var wrap = el('div', 'ww-attachments');
    attachments.forEach(function (att) {
      var isImage =
        att.contentType === 'image/png' ||
        att.contentType === 'image/jpeg' ||
        att.contentType === 'image/webp' ||
        att.contentType === 'image/gif';
      if (isImage) {
        var img = el('img', 'ww-att-img');
        img.alt = att.filename || 'Image attachment';
        fetchBlobUrl(att.url, true, gen)
          .then(function (objUrl) {
            if (gen !== authGeneration) return;
            img.src = objUrl;
          })
          .catch(function () {
            img.remove();
          });
        img.addEventListener('click', function () {
          if (img.src) openLightbox(img.src);
        });
        wrap.appendChild(img);
      } else {
        var btn = el('button', 'ww-att-link');
        btn.type = 'button';
        btn.appendChild(svgIcon('paperclip', 13));
        btn.appendChild(el('span', '', att.filename || 'Attachment'));
        if (att.sizeBytes) {
          btn.appendChild(el('span', 'ww-att-size', formatBytes(att.sizeBytes)));
        }
        btn.addEventListener('click', function () {
          fetchBlobUrl(att.url, false, gen)
            .then(function (objUrl) {
              if (gen !== authGeneration) return;
              var a = document.createElement('a');
              a.href = objUrl;
              a.download = att.filename || 'attachment';
              a.click();
            })
            .catch(function () {});
        });
        wrap.appendChild(btn);
      }
    });
    container.appendChild(wrap);
  }

  function renderMessagesInto(msgList, messages, gen) {
    revokeBlobs();
    msgList.innerHTML = '';

    var groups = [];
    messages.forEach(function (m) {
      var dir = m.direction === 'inbound' ? 'inbound' : 'outbound';
      var sender = m.senderLabel || (dir === 'inbound' ? 'You' : 'Support');
      var prev = groups.length > 0 ? groups[groups.length - 1] : null;
      if (prev && prev.dir === dir && prev.sender === sender) {
        prev.items.push(m);
      } else {
        groups.push({ dir: dir, sender: sender, items: [m] });
      }
    });

    groups.forEach(function (group) {
      var gEl = el(
        'div',
        'ww-msg-group ' + (group.dir === 'inbound' ? 'ww-msg-group-in' : 'ww-msg-group-out'),
      );
      group.items.forEach(function (m, idx) {
        var cls = 'ww-msg ' + (group.dir === 'inbound' ? 'ww-msg-inbound' : 'ww-msg-outbound');
        if (idx > 0) cls += ' is-mid';
        if (idx === group.items.length - 1) cls += ' is-last';
        var bubble = el('div', cls);
        if (m.bodyText) {
          var textEl = el('div', 'ww-msg-text');
          appendSafeTextWithLinks(textEl, m.bodyText);
          bubble.appendChild(textEl);
        }
        renderAttachments(bubble, m.attachments, gen);
        gEl.appendChild(bubble);
      });

      var lastMsg = group.items[group.items.length - 1];
      var timeText = lastMsg && lastMsg.createdAt ? formatRelativeTime(lastMsg.createdAt) : '';
      var metaLabel =
        group.dir === 'outbound' ? group.sender + (timeText ? ' · ' + timeText : '') : timeText;
      if (metaLabel) gEl.appendChild(el('div', 'ww-msg-meta', metaLabel));
      msgList.appendChild(gEl);
    });
  }

  function renderPendingBubble(pending) {
    var gEl = el('div', 'ww-msg-group ww-msg-group-in');
    var bubble = el('div', 'ww-msg ww-msg-inbound is-last is-pending');
    if (pending.bodyText) {
      bubble.appendChild(el('div', 'ww-msg-text', pending.bodyText));
    }
    if (pending.fileNames && pending.fileNames.length > 0) {
      var wrap = el('div', 'ww-attachments');
      pending.fileNames.forEach(function (name) {
        var chip = el('span', 'ww-att-link');
        chip.appendChild(svgIcon('paperclip', 12));
        chip.appendChild(el('span', '', name));
        wrap.appendChild(chip);
      });
      bubble.appendChild(wrap);
    }
    gEl.appendChild(bubble);
    gEl.appendChild(el('div', 'ww-msg-meta', 'Sending...'));
    return gEl;
  }

  function renderFileChips(container, files, onRemove) {
    revokeComposerBlobs();
    container.innerHTML = '';
    for (var i = 0; i < Math.min(files.length, 3); i++) {
      (function (idx) {
        var f = files[idx];
        var isImage = f.type && f.type.indexOf('image/') === 0;
        if (isImage) {
          var thumb = el('span', 'ww-file-thumb');
          var objUrl = URL.createObjectURL(f);
          composerBlobUrls.push(objUrl);
          var img = document.createElement('img');
          img.src = objUrl;
          img.alt = f.name || 'Image attachment';
          thumb.appendChild(img);
          var rmThumb = el('button', 'ww-file-thumb-x');
          rmThumb.type = 'button';
          rmThumb.setAttribute('aria-label', 'Remove ' + f.name);
          rmThumb.appendChild(svgIcon('close', 10));
          rmThumb.addEventListener('click', function () {
            onRemove(idx);
          });
          thumb.appendChild(rmThumb);
          container.appendChild(thumb);
          return;
        }
        var chip = el('span', 'ww-file-chip');
        chip.appendChild(el('span', 'ww-file-chip-name', f.name));
        chip.appendChild(el('span', 'ww-file-chip-size', formatBytes(f.size)));
        var rm = el('button', 'ww-file-chip-x');
        rm.type = 'button';
        rm.setAttribute('aria-label', 'Remove ' + f.name);
        rm.appendChild(svgIcon('close', 11));
        rm.addEventListener('click', function () {
          onRemove(idx);
        });
        chip.appendChild(rm);
        container.appendChild(chip);
      })(i);
    }
  }

  function renderTabBar(activeTab) {
    var nav = el('nav', 'ww-tabbar');
    nav.setAttribute('aria-label', 'Support navigation');

    var homeBtn = el('button', 'ww-tab' + (activeTab === 'home' ? ' is-active' : ''));
    homeBtn.type = 'button';
    if (activeTab === 'home') homeBtn.setAttribute('aria-current', 'page');
    var homeIco = el('span', 'ww-tab-icon');
    homeIco.appendChild(svgIcon('home', 20));
    homeBtn.appendChild(homeIco);
    homeBtn.appendChild(el('span', 'ww-tab-label', 'Home'));
    homeBtn.addEventListener('click', function () {
      if (view === 'home') return;
      lastTab = 'home';
      view = 'home';
      errorText = '';
      render();
    });

    var msgBtn = el('button', 'ww-tab' + (activeTab === 'list' ? ' is-active' : ''));
    msgBtn.type = 'button';
    if (activeTab === 'list') msgBtn.setAttribute('aria-current', 'page');
    var msgIco = el('span', 'ww-tab-icon');
    msgIco.appendChild(svgIcon('messages', 20));
    var unreadTotal = countUnreadThreads();
    if (unreadTotal > 0) {
      msgIco.appendChild(el('span', 'ww-tab-badge', unreadTotal > 9 ? '9+' : String(unreadTotal)));
    }
    msgBtn.appendChild(msgIco);
    msgBtn.appendChild(el('span', 'ww-tab-label', 'Messages'));
    msgBtn.addEventListener('click', function () {
      if (view === 'list') return;
      lastTab = 'list';
      view = 'list';
      errorText = '';
      render();
      loadThreads(true);
    });

    nav.appendChild(homeBtn);
    nav.appendChild(msgBtn);
    return nav;
  }

  function renderHomeContent(brandTitle) {
    var body = el('div', 'ww-home-body');
    var hero = el('div', 'ww-home-hero');

    var top = el('div', 'ww-home-top');
    top.appendChild(renderLogo('ww-logo-md', brandTitle));
    var closeBtn = el('button', 'ww-icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close support chat');
    closeBtn.appendChild(svgIcon('close', 18));
    closeBtn.addEventListener('click', closePanel);
    top.appendChild(closeBtn);
    hero.appendChild(top);

    var greeting = el('div', 'ww-home-greeting');
    var homeHeadline =
      theme.greeting && !/^(hi|hello|hey)\b/i.test(theme.greeting.trim())
        ? theme.greeting.trim()
        : 'How can we help?';
    greeting.appendChild(el('h1', 'ww-home-hi', 'Hello there.'));
    greeting.appendChild(el('p', 'ww-home-question', homeHeadline));
    hero.appendChild(greeting);
    body.appendChild(hero);

    var cards = el('div', 'ww-home-cards');
    if (errorText) cards.appendChild(el('div', 'ww-error', errorText));

    var askCard = el('button', 'ww-home-card');
    askCard.type = 'button';
    var askText = el('span', 'ww-home-card-text');
    askText.appendChild(el('span', 'ww-home-card-title', 'Ask a question'));
    askText.appendChild(el('span', 'ww-home-card-sub', 'Typically replies within a day'));
    askCard.appendChild(askText);
    var askIco = el('span', 'ww-home-card-icon');
    askIco.appendChild(svgIcon('send-plane', 18));
    askCard.appendChild(askIco);
    askCard.addEventListener('click', function () {
      lastTab = 'home';
      view = 'compose';
      errorText = '';
      render();
    });
    cards.appendChild(askCard);

    if (threads.length > 0) {
      var latest = threads[0];
      var unread = isThreadUnread(latest);
      var isClosed = latest.status === 'closed';
      var rBtn = el('button', 'ww-home-card ww-home-recent-card');
      rBtn.type = 'button';
      rBtn.appendChild(el('span', 'ww-home-recent-label', 'Recent message'));
      var rRow = el('span', 'ww-home-recent-row');
      rRow.appendChild(renderLogo('ww-logo-sm', brandTitle));
      var main = el('span', 'ww-thread-main');
      var rTop = el('span', 'ww-thread-top');
      rTop.appendChild(
        el(
          'span',
          'ww-thread-subject' + (unread ? ' is-unread' : ''),
          latest.subject || brandTitle,
        ),
      );
      rTop.appendChild(el('span', 'ww-thread-time', formatRelativeTime(latest.lastMessageAt)));
      main.appendChild(rTop);
      var rBottom = el('span', 'ww-thread-bottom');
      rBottom.appendChild(
        el(
          'span',
          'ww-thread-snippet' + (unread ? ' is-unread' : ''),
          latest.latestSnippet || 'Tap to view conversation',
        ),
      );
      if (unread) {
        var rDot = el('span', 'ww-thread-dot');
        rDot.setAttribute('aria-label', 'Unread reply');
        rBottom.appendChild(rDot);
      } else if (isClosed) {
        rBottom.appendChild(el('span', 'ww-thread-resolved', 'Resolved'));
      }
      main.appendChild(rBottom);
      rRow.appendChild(main);
      rBtn.appendChild(rRow);
      rBtn.addEventListener('click', function () {
        lastTab = 'home';
        loadThread(latest.id, false);
      });
      cards.appendChild(rBtn);
    }

    body.appendChild(cards);
    var powered = renderPoweredBy('ww-home-powered');
    if (powered) body.appendChild(powered);
    return body;
  }

  function renderComposer(draft, onSubmit, opts) {
    var options = opts || {};
    var allowAttachments = options.allowAttachments !== false;
    var requireEmail = options.requireEmail === true;
    var footer = el('div', 'ww-footer');
    var form = el('form', 'ww-composer');
    var emailInput = null;

    if (requireEmail) {
      var emailRow = el('div', 'ww-guest-email-row');
      var emailLabel = el('label', 'ww-guest-email-label', 'Your email');
      emailLabel.setAttribute('for', 'ww-guest-email');
      emailInput = document.createElement('input');
      emailInput.id = 'ww-guest-email';
      emailInput.type = 'email';
      emailInput.required = true;
      emailInput.autocomplete = 'email';
      emailInput.setAttribute('inputmode', 'email');
      emailInput.maxLength = 254;
      emailInput.placeholder = 'you@example.com';
      emailInput.className = 'ww-guest-email-input';
      emailInput.value = draft.email || guestEmail || '';
      emailInput.disabled = Boolean(loading && pendingOutgoing);
      if (!draft.email && guestEmail) draft.email = guestEmail;
      emailRow.appendChild(emailLabel);
      emailRow.appendChild(emailInput);
      form.appendChild(emailRow);
    }

    var chips = allowAttachments ? el('div', 'ww-file-list') : null;
    var input = el('textarea', 'ww-composer-input');
    input.placeholder = options.placeholder || 'Message...';
    input.rows = 1;
    input.maxLength = 10000;
    input.value = pendingOutgoing ? '' : draft.body;
    input.disabled = Boolean(loading && pendingOutgoing);

    var sendBtn = el('button', 'ww-send-btn');
    sendBtn.type = 'submit';
    sendBtn.setAttribute('aria-label', pendingOutgoing ? 'Sending message' : 'Send message');
    if (pendingOutgoing) {
      sendBtn.appendChild(el('span', 'ww-spinner'));
    } else {
      sendBtn.appendChild(svgIcon('send-arrow', 16));
    }

    var syncEnabled = function () {
      var hasBody = draft.body.trim().length > 0;
      var hasFiles = allowAttachments && draft.files.length > 0;
      var hasEmail = !requireEmail || String(draft.email || '').trim().length > 0;
      sendBtn.disabled = loading || !hasEmail || (!hasBody && !hasFiles);
    };

    var syncChips = function () {
      if (!chips || !allowAttachments) return;
      renderFileChips(chips, draft.files, function (idx) {
        draft.files.splice(idx, 1);
        syncChips();
        syncEnabled();
      });
    };

    if (emailInput) {
      emailInput.addEventListener('input', function () {
        draft.email = emailInput.value;
        guestEmail = emailInput.value;
        syncEnabled();
      });
      emailInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          input.focus();
        }
      });
    }

    input.addEventListener('input', function () {
      draft.body = input.value;
      autoSizeTextarea(input);
      syncEnabled();
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!sendBtn.disabled) form.requestSubmit();
      }
    });

    if (allowAttachments) {
      input.addEventListener('paste', function (e) {
        var pasted = extractPastedImages(e);
        if (pasted.length === 0) return;
        draft.files = appendFiles(draft.files, pasted);
        if (errorText) {
          render();
          return;
        }
        syncChips();
        syncEnabled();
      });

      form.addEventListener('dragover', function (e) {
        e.preventDefault();
        form.classList.add('is-drag');
      });
      form.addEventListener('dragleave', function () {
        form.classList.remove('is-drag');
      });
      form.addEventListener('drop', function (e) {
        e.preventDefault();
        form.classList.remove('is-drag');
        var dropped = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files : [];
        if (!dropped.length) return;
        draft.files = appendFiles(draft.files, dropped);
        if (errorText) {
          render();
          return;
        }
        syncChips();
        syncEnabled();
      });

      if (!pendingOutgoing) syncChips();
    }
    syncEnabled();

    var bar = el('div', 'ww-composer-bar');
    var tools = el('div', 'ww-composer-tools');
    if (allowAttachments) {
      var attachLabel = el('label', 'ww-attach-btn');
      attachLabel.setAttribute('aria-label', 'Attach files');
      attachLabel.title = 'Attach files or paste screenshot (max 3)';
      attachLabel.appendChild(svgIcon('paperclip', 17));
      var fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.multiple = true;
      fileInput.className = 'ww-file-input';
      fileInput.disabled = Boolean(loading && pendingOutgoing);
      fileInput.addEventListener('change', function () {
        draft.files = appendFiles(draft.files, fileInput.files || []);
        fileInput.value = '';
        if (errorText) {
          render();
          return;
        }
        syncChips();
        syncEnabled();
      });
      attachLabel.appendChild(fileInput);
      tools.appendChild(attachLabel);
    }

    bar.appendChild(tools);
    bar.appendChild(sendBtn);

    if (chips) form.appendChild(chips);
    form.appendChild(input);
    form.appendChild(bar);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var bodyText = input.value.trim();
      var files = allowAttachments ? draft.files.slice(0, 3) : [];
      var emailValue = emailInput ? emailInput.value.trim().toLowerCase() : '';
      if (requireEmail) {
        if (!isValidEmail(emailValue)) {
          errorText = 'Please enter a valid email address.';
          render();
          return;
        }
        draft.email = emailValue;
        guestEmail = emailValue;
      }
      if (!bodyText && files.length === 0) return;
      onSubmit(bodyText, files, sendBtn, emailValue);
    });

    footer.appendChild(form);
    var powered = renderPoweredBy('ww-composer-note');
    if (powered) footer.appendChild(powered);
    return { footer: footer, input: input, emailInput: emailInput };
  }

  function loadThreads(silent) {
    if (!sessionToken) return Promise.resolve();
    var gen = authGeneration;
    if (!silent) {
      loading = true;
      errorText = '';
      render();
    }
    return apiFetch('/api/widget/threads?limit=20', {}, gen)
      .then(function (res) {
        if (!res.ok) throw new Error('Could not load conversations.');
        return res.json();
      })
      .then(function (data) {
        if (gen !== authGeneration) return;
        threads = Array.isArray(data.threads) ? data.threads : [];
      })
      .catch(function (err) {
        if (gen !== authGeneration || (err && err.name === 'AbortError')) return;
        if (!silent) errorText = err.message || 'Could not load conversations.';
      })
      .finally(function () {
        if (gen !== authGeneration) return;
        if (!silent) {
          loading = false;
          render();
        } else if (view === 'list') {
          var slot = document.getElementById('ww-thread-list-slot');
          if (slot) renderThreadListItems(slot, theme.title || config.siteName || 'Support');
          var tabSlot = document.getElementById('ww-tabbar-slot');
          if (tabSlot) {
            tabSlot.replaceWith(renderTabBar('list'));
            var nextTab = rootEl.querySelector('.ww-tabbar');
            if (nextTab) nextTab.id = 'ww-tabbar-slot';
          }
        } else if (view === 'home') {
          render();
        }
      });
  }

  function loadThread(threadId, silent) {
    if (!sessionToken) return Promise.resolve();
    var gen = authGeneration;
    if (!silent) {
      loading = true;
      errorText = '';
      render();
    }
    return apiFetch('/api/widget/threads/' + encodeURIComponent(String(threadId)), {}, gen)
      .then(function (res) {
        if (!res.ok) throw new Error('Conversation not found.');
        return res.json();
      })
      .then(function (data) {
        if (gen !== authGeneration) return;
        if (silent && (!activeThread || activeThread.id !== threadId || view !== 'thread')) {
          return;
        }
        activeThread = data.thread || null;
        if (activeThread) markThreadSeen(activeThread);
        view = 'thread';
      })
      .catch(function (err) {
        if (gen !== authGeneration || (err && err.name === 'AbortError')) return;
        if (!silent) errorText = err.message || 'Could not load conversation.';
      })
      .finally(function () {
        if (gen !== authGeneration) return;
        if (!silent) {
          loading = false;
          render();
        } else if (view === 'thread' && activeThread && activeThread.id === threadId) {
          var msgList = document.getElementById('ww-messages-list');
          var scrollBody = document.getElementById('ww-thread-body');
          if (msgList) {
            var nearBottom =
              !scrollBody ||
              scrollBody.scrollHeight - scrollBody.scrollTop - scrollBody.clientHeight < 80;
            renderMessagesInto(
              msgList,
              Array.isArray(activeThread.messages) ? activeThread.messages : [],
              gen,
            );
            if (scrollBody && nearBottom) scrollBody.scrollTop = scrollBody.scrollHeight;
          }
        }
      });
  }

  function render() {
    revokeBlobs();
    revokeComposerBlobs();
    rootEl.innerHTML = '';
    var gen = authGeneration;
    var title = theme.title || config.siteName || 'Support';

    if (!sessionToken) {
      rootEl.appendChild(renderListHeader());
      var waitBody = el('div', 'ww-empty');
      if (verifiedAuthReceived || verifiedAuthIntended) {
        if (errorText) {
          waitBody.appendChild(svgIcon('lock', 22));
          waitBody.appendChild(el('div', 'ww-empty-title', 'Sign in required'));
          waitBody.appendChild(el('div', 'ww-empty-desc', errorText));
          var authRetryBtn = el('button', 'ww-retry-btn', 'Try again');
          authRetryBtn.type = 'button';
          authRetryBtn.addEventListener('click', retryVerifiedAuth);
          waitBody.appendChild(authRetryBtn);
        } else {
          waitBody.appendChild(el('span', 'ww-spinner ww-spinner-lg'));
          waitBody.appendChild(el('div', 'ww-empty-title', 'Connecting account'));
          waitBody.appendChild(el('div', 'ww-empty-desc', 'Signing you in securely...'));
        }
      } else if (allowGuest && !errorText) {
        waitBody.appendChild(el('span', 'ww-spinner ww-spinner-lg'));
        waitBody.appendChild(el('div', 'ww-empty-title', 'Starting support chat'));
        waitBody.appendChild(el('div', 'ww-empty-desc', 'Connecting securely...'));
      } else if (allowGuest && errorText) {
        waitBody.appendChild(svgIcon('help-bubble', 22));
        waitBody.appendChild(el('div', 'ww-empty-title', 'Unable to start chat'));
        waitBody.appendChild(el('div', 'ww-empty-desc', errorText));
        var retryBtn = el('button', 'ww-retry-btn', 'Try again');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', function () {
          guestAutoRetryAttempted = false;
          startGuestSession();
        });
        waitBody.appendChild(retryBtn);
      } else {
        waitBody.appendChild(svgIcon('lock', 22));
        if (errorText) {
          waitBody.appendChild(el('div', 'ww-empty-title', 'Sign in required'));
          waitBody.appendChild(el('div', 'ww-empty-desc', errorText));
          var fallbackRetryBtn = el('button', 'ww-retry-btn', 'Try again');
          fallbackRetryBtn.type = 'button';
          fallbackRetryBtn.addEventListener('click', retryVerifiedAuth);
          waitBody.appendChild(fallbackRetryBtn);
        } else {
          waitBody.appendChild(el('div', 'ww-empty-title', 'Waiting for account'));
          waitBody.appendChild(
            el('div', 'ww-empty-desc', 'Sign in on this site to securely access your messages.'),
          );
        }
      }
      rootEl.appendChild(waitBody);
      return;
    }

    // Zero-form conversational start
    if (view === 'compose') {
      rootEl.appendChild(renderConversationHeader(title, 'Typically replies within a day'));
      var cBody = el('div', 'ww-thread-body');
      if (errorText) cBody.appendChild(el('div', 'ww-error', errorText));

      var welcomeList = el('div', 'ww-messages');
      var wGroup = el('div', 'ww-msg-group ww-msg-group-out');
      var wBubble = el('div', 'ww-msg ww-msg-outbound is-last');
      wBubble.appendChild(
        el('div', 'ww-msg-text', theme.greeting || 'Hi there. How can we help you today?'),
      );
      wGroup.appendChild(wBubble);
      wGroup.appendChild(el('div', 'ww-msg-meta', title + ' · Just now'));
      welcomeList.appendChild(wGroup);
      if (pendingOutgoing && pendingOutgoing.threadId === 'compose') {
        welcomeList.appendChild(renderPendingBubble(pendingOutgoing));
      }
      cBody.appendChild(welcomeList);
      rootEl.appendChild(cBody);

      var composed = renderComposer(
        composeDraft,
        function (bodyText, files, sendBtn, emailValue) {
          var submitGen = authGeneration;
          var submitIsGuest = isGuest;
          loading = true;
          errorText = '';
          pendingOutgoing = {
            threadId: 'compose',
            bodyText: bodyText,
            fileNames: files.map(function (f) {
              return f.name;
            }),
          };
          sendBtn.disabled = true;
          render();

          var reqOpts;
          if (!submitIsGuest && files.length > 0) {
            var fd = new FormData();
            fd.append('body', bodyText || 'Attachment');
            if (pageUrl) fd.append('pageUrl', pageUrl);
            files.forEach(function (f) {
              fd.append('attachments', f);
            });
            reqOpts = { method: 'POST', body: fd };
          } else {
            var payload = {
              body: bodyText,
              pageUrl: pageUrl || undefined,
            };
            if (submitIsGuest && emailValue) {
              payload.email = emailValue;
            }
            reqOpts = {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            };
          }

          apiFetch('/api/widget/threads', reqOpts, submitGen)
            .then(function (res) {
              return res.json().then(function (data) {
                if (!res.ok)
                  throw new Error((data.error && data.error.message) || 'Failed to send.');
                return data;
              });
            })
            .then(function (data) {
              if (submitGen !== authGeneration) return;
              composeDraft = { email: guestEmail, body: '', files: [] };
              activeThread = data.thread;
              if (activeThread) markThreadSeen(activeThread);
              view = 'thread';
              loadThreads(true);
            })
            .catch(function (err) {
              if (submitGen !== authGeneration || (err && err.name === 'AbortError')) return;
              errorText = err.message || 'Failed to send message.';
            })
            .finally(function () {
              if (submitGen !== authGeneration) return;
              pendingOutgoing = null;
              loading = false;
              render();
            });
        },
        {
          allowAttachments: !isGuest,
          requireEmail: isGuest,
        },
      );

      rootEl.appendChild(composed.footer);
      autoSizeTextarea(composed.input);
      cBody.scrollTop = cBody.scrollHeight;
      if (panelOpen && !pendingOutgoing) {
        setTimeout(function () {
          try {
            if (composed.emailInput && !composed.emailInput.value.trim()) {
              composed.emailInput.focus();
            } else {
              composed.input.focus();
            }
          } catch (e) {}
        }, 40);
      }
      return;
    }

    // Active conversation thread view
    if (view === 'thread' && activeThread) {
      var draft = getReplyDraft(activeThread.id);
      var isClosed = activeThread.status === 'closed';
      rootEl.appendChild(
        renderConversationHeader(activeThread.subject || title, isClosed ? 'Resolved' : 'Open', {
          statusDot: isClosed ? 'closed' : 'open',
        }),
      );

      var tBody = el('div', 'ww-thread-body');
      tBody.id = 'ww-thread-body';
      if (errorText) tBody.appendChild(el('div', 'ww-error', errorText));

      var msgList = el('div', 'ww-messages');
      msgList.id = 'ww-messages-list';
      renderMessagesInto(
        msgList,
        Array.isArray(activeThread.messages) ? activeThread.messages : [],
        gen,
      );
      if (pendingOutgoing && pendingOutgoing.threadId === activeThread.id) {
        msgList.appendChild(renderPendingBubble(pendingOutgoing));
      }
      tBody.appendChild(msgList);
      rootEl.appendChild(tBody);

      var replyComposer = renderComposer(
        draft,
        function (bodyText, files, sendBtn) {
          var submitGen = authGeneration;
          var currentThreadId = activeThread.id;
          loading = true;
          errorText = '';
          pendingOutgoing = {
            threadId: currentThreadId,
            bodyText: bodyText,
            fileNames: files.map(function (f) {
              return f.name;
            }),
          };
          sendBtn.disabled = true;
          render();

          var reqOpts;
          if (!isGuest && files.length > 0) {
            var fd = new FormData();
            fd.append('body', bodyText || 'Attachment');
            if (pageUrl) fd.append('pageUrl', pageUrl);
            files.forEach(function (f) {
              fd.append('attachments', f);
            });
            reqOpts = { method: 'POST', body: fd };
          } else {
            reqOpts = {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                body: bodyText,
                pageUrl: pageUrl || undefined,
              }),
            };
          }

          apiFetch(
            '/api/widget/threads/' + encodeURIComponent(String(currentThreadId)) + '/messages',
            reqOpts,
            submitGen,
          )
            .then(function (res) {
              return res.json().then(function (data) {
                if (!res.ok)
                  throw new Error((data.error && data.error.message) || 'Failed to reply.');
                return data;
              });
            })
            .then(function () {
              if (submitGen !== authGeneration) return;
              replyDrafts[String(currentThreadId)] = { body: '', files: [] };
              pendingOutgoing = null;
              return loadThread(currentThreadId, false);
            })
            .catch(function (err) {
              if (submitGen !== authGeneration || (err && err.name === 'AbortError')) return;
              errorText = err.message || 'Failed to send reply.';
            })
            .finally(function () {
              if (submitGen !== authGeneration) return;
              pendingOutgoing = null;
              loading = false;
              render();
            });
        },
        {
          allowAttachments: !isGuest,
          placeholder: isClosed ? 'Reply to reopen this conversation...' : 'Message...',
        },
      );

      rootEl.appendChild(replyComposer.footer);
      autoSizeTextarea(replyComposer.input);
      tBody.scrollTop = tBody.scrollHeight;
      if (lightboxSrc) renderLightbox();
      return;
    }

    // Home tab view (Intercom Fin minimal 2-tab layout)
    if (view === 'home') {
      rootEl.appendChild(renderHomeContent(title));
      var homeTabbar = renderTabBar('home');
      homeTabbar.id = 'ww-tabbar-slot';
      rootEl.appendChild(homeTabbar);
      return;
    }

    // Minimalist Messages list view (Intercom Fin style)
    rootEl.appendChild(renderListHeader());
    var listBody = el('div', 'ww-list-body');
    if (errorText) listBody.appendChild(el('div', 'ww-error', errorText));

    var listSlot = el('div', '');
    listSlot.id = 'ww-thread-list-slot';
    listSlot.style.flex = '1';
    listSlot.style.display = 'flex';
    listSlot.style.flexDirection = 'column';
    renderThreadListItems(listSlot, title);
    listBody.appendChild(listSlot);
    rootEl.appendChild(listBody);

    var listFooter = el('div', 'ww-list-footer');
    var askBtn = el('button', 'ww-ask-pill');
    askBtn.type = 'button';
    askBtn.appendChild(el('span', '', 'Ask a question'));
    askBtn.appendChild(svgIcon('help-bubble', 16));
    askBtn.addEventListener('click', function () {
      lastTab = 'list';
      view = 'compose';
      errorText = '';
      render();
    });
    listFooter.appendChild(askBtn);
    rootEl.appendChild(listFooter);

    var listTabbar = renderTabBar('list');
    listTabbar.id = 'ww-tabbar-slot';
    rootEl.appendChild(listTabbar);
  }

  function startGuestSession() {
    if (!allowGuest || verifiedAuthReceived || verifiedAuthIntended || guestSessionLoading) return;
    if (sessionToken && !isGuest) return;
    guestSessionLoading = true;
    authGeneration += 1;
    var gen = authGeneration;
    errorText = '';
    render();

    var storedToken = readStoredGuestToken();
    var body = { publicKey: config.publicKey };
    if (storedToken) body.guestToken = storedToken;

    var controller = new AbortController();
    var release = trackController(controller);
    fetch('/api/widget/guest-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      signal: controller.signal,
      body: JSON.stringify(body),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (!res.ok) {
              throw new Error(
                (data && data.error && data.error.message) || 'Unable to start support chat.',
              );
            }
            return data;
          });
      })
      .then(function (data) {
        if (gen !== authGeneration || verifiedAuthReceived || verifiedAuthIntended) return;
        guestSessionLoading = false;
        isGuest = true;
        sessionToken = data.sessionToken;
        guestId = data.guestId || null;
        guestAutoRetryAttempted = false;
        if (data.guestToken) writeStoredGuestToken(data.guestToken);
        render();
        loadThreads(false);
        startSse();
      })
      .catch(function (err) {
        if (
          gen !== authGeneration ||
          verifiedAuthReceived ||
          verifiedAuthIntended ||
          (err && err.name === 'AbortError')
        ) {
          return;
        }
        guestSessionLoading = false;
        isGuest = false;
        guestId = null;
        sessionToken = null;
        errorText = (err && err.message) || 'Unable to start support chat.';
        render();
      })
      .finally(release);
  }

  function scheduleGuestSession() {
    clearGuestInitTimer();
    if (!allowGuest || verifiedAuthReceived || verifiedAuthIntended || sessionToken) return;
    guestInitTimer = setTimeout(function () {
      guestInitTimer = null;
      if (!allowGuest || verifiedAuthReceived || verifiedAuthIntended || sessionToken) return;
      startGuestSession();
    }, 150);
  }

  function exchangeSession(payload) {
    if (!payload || !payload.userId || !payload.ts || !payload.sig) return;
    clearGuestInitTimer();
    verifiedAuthIntended = true;
    verifiedAuthReceived = true;
    lastAuthPayload = payload;
    var nextIdentityKey =
      String(payload.userId) +
      '\n' +
      (payload.email ? String(payload.email) : '') +
      '\n' +
      (payload.name ? String(payload.name) : '');

    if (isGuest) {
      clearSessionState(false);
    } else if (currentIdentityKey !== null && currentIdentityKey !== nextIdentityKey) {
      clearSessionState(false);
    } else if (currentIdentityKey === null) {
      authGeneration += 1;
    }

    currentIdentityKey = nextIdentityKey;
    var gen = authGeneration;
    pageUrl = typeof payload.pageUrl === 'string' ? payload.pageUrl : '';
    errorText = '';
    render();

    var controller = new AbortController();
    var release = trackController(controller);
    fetch('/api/widget/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      signal: controller.signal,
      body: JSON.stringify({
        publicKey: config.publicKey,
        userId: String(payload.userId),
        email: payload.email ? String(payload.email) : '',
        name: payload.name ? String(payload.name) : '',
        ts: payload.ts,
        sig: String(payload.sig),
      }),
    })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok)
            throw new Error((data.error && data.error.message) || 'Authentication failed.');
          return data;
        });
      })
      .then(function (data) {
        if (gen !== authGeneration) return;
        isGuest = false;
        guestId = null;
        sessionToken = data.sessionToken;
        verifiedAutoRefreshAttempted = false;
        if (data.widget && data.widget.maxAttachmentBytes) {
          maxAttachmentBytes = Number(data.widget.maxAttachmentBytes);
        }
        render();
        loadThreads(false);
        startSse();
      })
      .catch(function (err) {
        if (gen !== authGeneration || (err && err.name === 'AbortError')) return;
        sessionToken = null;
        errorText = err.message || 'Unable to verify identity.';
        render();
      })
      .finally(release);
  }

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (lightboxSrc) {
      closeLightbox();
    } else {
      closePanel();
    }
  });

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    if (allowedOrigins.indexOf(event.origin) === -1) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    parentOrigin = event.origin;
    if (data.type === 'arcops:widget:theme') {
      setAppearance(data.appearance);
    } else if (data.type === 'arcops:widget:auth_intent') {
      if (data.hasAuth === true) {
        clearGuestInitTimer();
        var wasIntended = verifiedAuthIntended;
        verifiedAuthIntended = true;
        if (!wasIntended && !sessionToken) render();
      }
    } else if (data.type === 'arcops:widget:reset') {
      clearGuestInitTimer();
      verifiedAuthIntended = false;
      verifiedAuthReceived = false;
      lastAuthPayload = null;
      verifiedAutoRefreshAttempted = false;
      guestAutoRetryAttempted = false;
      clearSessionState(false);
      render();
      if (allowGuest) scheduleGuestSession();
    } else if (data.type === 'arcops:widget:auth') {
      exchangeSession(data.payload);
    } else if (data.type === 'arcops:widget:visibility') {
      panelOpen = Boolean(data.open);
      if (panelOpen) {
        if (unreadCount > 0) {
          unreadCount = 0;
          notifyUnread();
        }
        if (sessionToken) {
          if (view === 'thread' && activeThread) {
            markThreadSeen(activeThread);
            loadThread(activeThread.id, true);
          }
          loadThreads(true);
        }
        startSse();
      } else {
        schedulePoll();
      }
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      stopSse();
      stopPolling();
    } else if (sessionToken) {
      startSse();
    }
  });

  preloadLogo();
  render();

  if (window.parent && window.parent !== window) {
    for (var i = 0; i < allowedOrigins.length; i++) {
      try {
        window.parent.postMessage({ type: 'arcops:widget:ready', theme: theme }, allowedOrigins[i]);
      } catch (e) {}
    }
  }
  if (allowGuest) {
    scheduleGuestSession();
  }
})();
