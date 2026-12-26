(function () {
  'use strict';
  var w = window,
    d = document,
    n = navigator,
    l = location;
  if (w.__ts_initialized || n.webdriver || typeof w.callPhantom === 'function') return;
  w.__ts_initialized = true;

  var s = d.currentScript;
  var EP = s ? s.src.replace('/t.js', '/api/collect') : 'https://arcops.cc/api/collect';
  var SID = s && (s.getAttribute('data-site') || s.getAttribute('data-site-id'));
  if (!SID) return;
  var EX = ((s && s.getAttribute('data-exclude-paths')) || '')
    .split(',')
    .map(function (p) {
      return p.trim();
    })
    .filter(Boolean);

  function isEx() {
    var p = l.pathname || '/';
    for (var i = 0; i < EX.length; i++) {
      var x = EX[i];
      if (x.charAt(0) !== '/') x = '/' + x;
      if (x === '/') {
        if (p === '/') return true;
        continue;
      }
      var b = x.slice(-1) === '/' ? x.slice(0, -1) : x;
      if (p === b || p.indexOf(b + '/') === 0) return true;
    }
    return false;
  }

  var VK = '_ts_vid',
    SK = '_ts_sid',
    TK = '_ts_sts',
    IK = '_ts_id',
    UK = '_ts_utm',
    idCtx = null;
  var TIMEOUT = 30 * 60 * 1000;
  var vid = localStorage.getItem(VK);
  if (!vid) {
    vid = uid();
    localStorage.setItem(VK, vid);
  }
  d.cookie = VK + '=' + vid + ';path=/;max-age=31536000;SameSite=Lax';

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
  }

  function getSid() {
    var st = sessionStorage.getItem(SK);
    var ts = parseInt(sessionStorage.getItem(TK) || '0', 10);
    var sid = st && Date.now() - ts < TIMEOUT ? st : uid();
    if (sid !== st) {
      sessionStorage.setItem(SK, sid);
      try {
        sessionStorage.removeItem(UK);
      } catch (e) {}
    }
    sessionStorage.setItem(TK, String(Date.now()));
    d.cookie = SK + '=' + sid + ';path=/;max-age=1800;SameSite=Lax';
    return sid;
  }

  var BOUNCE_RE =
    /^(accounts\.google\.com|appleid\.apple\.com|github\.com|checkout\.stripe\.com|pay\.google\.com|app\.oxapay\.com|checkout\.paygate\.to|(.+\.)?(waffo\.com|boomfi\.xyz|oxapay\.com|paygate\.to))$/;

  function cleanRef(ref) {
    if (!ref) return '';
    try {
      var h = new URL(ref).hostname.toLowerCase();
      var self = (l.hostname || '').toLowerCase().replace(/^www\./, '');
      if (!h || h.replace(/^www\./, '') === self || BOUNCE_RE.test(h)) return '';
      return ref;
    } catch (e) {
      return '';
    }
  }

  function getUtm() {
    var p = new URLSearchParams(l.search);
    var u = {},
      has = false;
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach(function (k) {
      var v = p.get(k);
      if (v) {
        u[k] = v;
        has = true;
      }
    });
    try {
      if (has) {
        sessionStorage.setItem(UK, JSON.stringify(u));
        return u;
      }
      var sv = sessionStorage.getItem(UK);
      if (sv) return JSON.parse(sv) || u;
    } catch (e) {}
    return u;
  }

  function send(data) {
    if (data.type !== 'identify' && idCtx) {
      if (idCtx.user_id) data.user_id = idCtx.user_id;
      if (idCtx.account_id) data.account_id = idCtx.account_id;
    }
    data.site_id = SID;
    data.visitor_id = vid;
    data.session_id = getSid();
    data.url = l.href;
    data.pathname = l.pathname;
    data.hostname = l.hostname;
    data.referrer = cleanRef(d.referrer || '');
    data.screen_width = screen.width;
    data.screen_height = screen.height;
    if (
      (d.visibilityState === 'visible' && w.outerWidth === 0 && w.outerHeight === 0) ||
      (Array.isArray(n.languages) && n.languages.length === 0)
    )
      data.hd = 1;
    Object.assign(data, getUtm());
    var body = JSON.stringify(data);
    if (n.sendBeacon) {
      n.sendBeacon(EP, body);
    } else {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', EP, true);
      xhr.setRequestHeader('Content-Type', 'text/plain');
      xhr.send(body);
    }
  }

  if (isEx()) getSid();
  else send({ type: 'pageview' });

  function track(name, props) {
    if (typeof name !== 'string' || !name || isEx()) return;
    var pl = { type: 'event', name: name };
    if (props && typeof props === 'object') {
      try {
        pl.props = JSON.stringify(props);
      } catch (e) {}
    }
    send(pl);
  }

  function identify(id, traits) {
    var pl = { type: 'identify' },
      fp;
    if (typeof id === 'string') {
      var tr = id.trim();
      if (!tr || tr.length > 254) return;
      if (tr.indexOf('@') > 0) {
        pl.email = tr.toLowerCase();
        if (traits && typeof traits === 'object') {
          try {
            pl.traits = JSON.stringify(traits);
          } catch (e) {}
        }
        fp = 'email:' + pl.email;
        idCtx = null;
      } else {
        var uo = { id: tr };
        if (traits && typeof traits === 'object') {
          if (typeof traits.email === 'string') uo.email = traits.email.trim().toLowerCase();
          uo.traits = traits;
        }
        pl.user = uo;
        idCtx = { user_id: tr, account_id: null };
        fp = 'user:' + tr + ':' + (uo.email || '');
      }
    } else if (id && typeof id === 'object' && id.user) {
      if (typeof id.user.id !== 'string' || !id.user.id.trim()) return;
      pl.user = id.user;
      if (id.account) pl.account = id.account;
      idCtx = {
        user_id: id.user.id,
        account_id: id.account && typeof id.account.id === 'string' ? id.account.id : null,
      };
      try {
        fp = JSON.stringify(pl);
      } catch (e) {
        return;
      }
    } else return;

    try {
      if (sessionStorage.getItem(IK) === fp) return;
      sessionStorage.setItem(IK, fp);
    } catch (e) {}
    send(pl);
  }

  var lastUrl = l.href,
    startTs = Date.now(),
    lastInt = startTs;
  ['pointerdown', 'keydown', 'scroll'].forEach(function (ev) {
    w.addEventListener(
      ev,
      function () {
        lastInt = Date.now();
      },
      { passive: true },
    );
  });

  function checkRoute() {
    if (l.href !== lastUrl) {
      lastUrl = l.href;
      lastInt = Date.now();
      startTs = lastInt;
      if (!isEx()) send({ type: 'pageview' });
    }
  }
  ['pushState', 'replaceState'].forEach(function (fn) {
    var orig = history[fn];
    history[fn] = function () {
      orig.apply(this, arguments);
      setTimeout(checkRoute, 0);
    };
  });
  w.addEventListener('popstate', checkRoute);

  setInterval(function () {
    if (!isEx() && d.visibilityState === 'visible' && Date.now() - lastInt < TIMEOUT)
      send({ type: 'ping' });
  }, 60000);
  d.addEventListener('visibilitychange', function () {
    if (!isEx() && d.visibilityState === 'hidden' && Date.now() - startTs >= 5000)
      send({ type: 'ping' });
  });

  d.addEventListener(
    'click',
    function (e) {
      var t = e.target && e.target.closest ? e.target : null;
      if (!t) return;
      var g = t.closest('[data-arcops-goal],[data-arcops-event]');
      if (g) track(g.getAttribute('data-arcops-goal') || g.getAttribute('data-arcops-event'));
      var a = t.closest('a[href*="buy.stripe.com"]');
      if (a && a.href) {
        try {
          var u = new URL(a.href);
          if (!u.searchParams.get('client_reference_id')) {
            u.searchParams.set('client_reference_id', vid);
            a.href = u.toString();
          }
        } catch (err) {}
      }
    },
    { passive: true },
  );

  var mu = d.querySelector('meta[name="arcops:user"]');
  if (mu) {
    var uidVal = mu.getAttribute('content'),
      emVal = mu.getAttribute('data-email');
    if (uidVal) identify(uidVal, emVal ? { email: emVal } : undefined);
    else if (emVal) identify(emVal);
  }

  var q = (w.arcops && Array.isArray(w.arcops.q) ? w.arcops.q : []).concat(
    w.ts && Array.isArray(w.ts.q) ? w.ts.q : [],
  );
  var api = { track: track, identify: identify, vid: vid, sid: getSid };
  w.__ts = { vid: vid, sid: getSid };
  w.ts = api;
  w.arcops = api;
  q.forEach(function (args) {
    if (args && args[0] && typeof api[args[0]] === 'function')
      api[args[0]].apply(null, Array.prototype.slice.call(args, 1));
  });
})();
