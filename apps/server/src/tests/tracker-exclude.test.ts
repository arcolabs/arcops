import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const TRACKER_SCRIPT = readFileSync(path.join(import.meta.dir, '../../public/t.js'), 'utf8');

type SentPayload = Record<string, unknown>;

function createStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function runTrackerHarness(initialUrl: string, excludePaths = '/w/') {
  const sent: SentPayload[] = [];
  const listeners = new Map<string, Array<() => void>>();
  const docListeners = new Map<string, Array<(e?: unknown) => void>>();
  const intervals: Array<() => void> = [];
  let cookieJar = '';

  const locUrl = new URL(initialUrl);
  const location = {
    get href() {
      return locUrl.toString();
    },
    get pathname() {
      return locUrl.pathname;
    },
    get hostname() {
      return locUrl.hostname;
    },
    get search() {
      return locUrl.search;
    },
  };

  const history = {
    pushState(_state: unknown, _title: string, url: string) {
      const next = new URL(url, locUrl.origin);
      locUrl.href = next.toString();
    },
    replaceState(_state: unknown, _title: string, url: string) {
      const next = new URL(url, locUrl.origin);
      locUrl.href = next.toString();
    },
  };

  const scriptEl = {
    src: 'https://arcops.cc/t.js',
    getAttribute(name: string) {
      if (name === 'data-site') return '15';
      if (name === 'data-exclude-paths') return excludePaths;
      return null;
    },
  };

  const documentObj = {
    currentScript: scriptEl,
    referrer: '',
    visibilityState: 'visible',
    get cookie() {
      return cookieJar;
    },
    set cookie(val: string) {
      cookieJar = cookieJar ? `${cookieJar}; ${val}` : val;
    },
    addEventListener(type: string, fn: (e?: unknown) => void) {
      const arr = docListeners.get(type) ?? [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
    querySelector: () => null,
  };

  const windowObj: Record<string, unknown> = {
    addEventListener(type: string, fn: () => void) {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    navigator: {
      webdriver: false,
      sendBeacon: (_url: string, body: string) => {
        sent.push(JSON.parse(body) as SentPayload);
        return true;
      },
    },
    location,
    history,
    screen: { width: 1440, height: 900 },
    localStorage: createStorage(),
    sessionStorage: createStorage(),
    URLSearchParams,
    URL,
    Date,
    setTimeout: (fn: () => void) => {
      fn();
      return 1;
    },
    setInterval: (fn: () => void) => {
      intervals.push(fn);
      return intervals.length;
    },
  });

  vm.runInContext(TRACKER_SCRIPT, context);

  return {
    sent,
    window: windowObj as {
      ts?: {
        identify: (identity: unknown, traits?: unknown) => void;
        track: (name: string, props?: Record<string, unknown>) => void;
        vid: string;
        sid: () => string;
      };
    },
    get cookieJar() {
      return cookieJar;
    },
    pushUrl(path: string) {
      history.pushState({}, '', path);
    },
    tickPing() {
      for (const fn of intervals) fn();
    },
    hideAfter(msElapsed: number) {
      const origNow = Date.now;
      const base = origNow();
      Date.now = () => base + msElapsed;
      documentObj.visibilityState = 'hidden';
      try {
        for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      } finally {
        Date.now = origNow;
        documentObj.visibilityState = 'visible';
      }
    },
  };
}

describe('public/t.js workspace path exclusion (ARC-126)', () => {
  it('suppresses /w/* pageviews, pings, and events while keeping identify() and session cookies working', () => {
    const h = runTrackerHarness('https://arcops.cc/w/acme/chat', '/w/');
    expect(h.sent).toEqual([]);
    expect(h.cookieJar).toContain('_ts_vid=');
    expect(h.cookieJar).toContain('_ts_sid=');

    // Calling identify inside /w/* must emit ONLY `identify` and zero pageviews.
    h.window.ts?.identify({
      user: { id: 'usr_1', email: 'founder@acme.io' },
      account: { id: 'org_acme' },
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      type: 'identify',
      site_id: '15',
      pathname: '/w/acme/chat',
      user: { id: 'usr_1', email: 'founder@acme.io' },
      account: { id: 'org_acme' },
    });

    // Heartbeats, visibility pings, track() events, and /w/* SPA navs emit nothing.
    h.tickPing();
    h.hideAfter(10_000);
    h.window.ts?.track('workspace_button_click', { foo: 'bar' });
    h.pushUrl('/w/acme/sites/15/overview');
    h.pushUrl('/w');
    expect(h.sent).toHaveLength(1);

    // Navigating out of /w/* resumes normal marketing pageviews and events.
    h.pushUrl('/pricing?share_id=sl_tok');
    h.window.ts?.track('pricing_viewed');
    expect(h.sent.map((e) => [e.type, e.pathname])).toEqual([
      ['identify', '/w/acme/chat'],
      ['pageview', '/pricing'],
      ['event', '/pricing'],
    ]);
  });

  it('does not exclude unrelated paths sharing only the /w character prefix', () => {
    const h = runTrackerHarness('https://arcops.cc/website', '/w/');
    h.pushUrl('/waitlist');
    h.pushUrl('/s/tok_123');
    h.pushUrl('/w/acme/chat');
    expect(h.sent.map((e) => [e.type, e.pathname])).toEqual([
      ['pageview', '/website'],
      ['pageview', '/waitlist'],
      ['pageview', '/s/tok_123'],
    ]);
  });
});
