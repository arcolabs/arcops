import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, test } from 'bun:test';

process.env.DATABASE_URL ||= 'postgres://127.0.0.1:5432/widget_frame_unit_test';

let renderWidgetFrameHtml: typeof import('./frame').renderWidgetFrameHtml;

beforeAll(async () => {
  const frameMod = await import('./frame');
  renderWidgetFrameHtml = frameMod.renderWidgetFrameHtml;
});

function readRepoFile(relPath: string): string {
  return readFileSync(join(import.meta.dir, '../../../', relPath), 'utf8');
}

describe('widget frame config & frontend contract', () => {
  test('renderWidgetFrameHtml serializes allowGuest flag accurately', () => {
    const base = {
      publicKey: 'ww_0123456789abcdef01234567',
      enabled: true,
      siteName: 'Demo',
      siteDomain: 'demo.example.com',
      logoUrl: '/api/widget/logo?pk=ww_0123456789abcdef01234567',
      allowedOrigins: ['https://demo.example.com'],
      theme: { appearance: 'dark' as const },
      maxAttachmentBytes: 10 * 1024 * 1024,
    };

    const guestHtml = renderWidgetFrameHtml({ ...base, allowGuest: true });
    const guestMatch = guestHtml.match(
      /<script type="application\/json" id="ww-config">([^<]+)<\/script>/,
    );
    expect(guestMatch).not.toBeNull();
    expect(JSON.parse(guestMatch![1]!).allowGuest).toBe(true);

    const verifiedHtml = renderWidgetFrameHtml({ ...base, allowGuest: false });
    const verifiedMatch = verifiedHtml.match(
      /<script type="application\/json" id="ww-config">([^<]+)<\/script>/,
    );
    expect(verifiedMatch).not.toBeNull();
    expect(JSON.parse(verifiedMatch![1]!).allowGuest).toBe(false);

    expect(guestHtml).toMatch(/href="\/widget-frame\.css\?v=[a-z0-9]+"/);
    expect(guestHtml).toMatch(/src="\/widget-frame\.js\?v=[a-z0-9]+"/);
  });

  test('vite.config.ts sets short cache-control on widget loader and frame assets', () => {
    const viteCfg = readRepoFile('vite.config.ts');
    expect(viteCfg).toContain('public, max-age=300, stale-while-revalidate=60');
    expect(viteCfg).toContain("'/w.js'");
    expect(viteCfg).toContain("'/widget-frame.js'");
    expect(viteCfg).toContain("'/widget-frame.css'");
    expect(viteCfg).toContain('__WIDGET_ASSET_VERSION__');
  });

  test('w.js supports setTheme, initial data-theme override, and facade lazy iframe mounting', () => {
    const wJs = readRepoFile('public/w.js');

    expect(wJs).toContain('setTheme: setTheme');
    expect(wJs).toContain("type: 'arcops:widget:theme'");
    expect(wJs).toContain('state.themeOverride');
    expect(wJs).toContain("btn.addEventListener('pointerenter', ensureIframe)");
    expect(wJs).toContain("btn.addEventListener('focus', ensureIframe)");
    expect(wJs).toContain("type: 'arcops:widget:auth_intent'");
    // Unauthenticated cold visitors stay facade-lazy (no ensureIframe on load/ensureMount),
    // while identify() preserves immediate mount unless payload.lazy === true.
    const identifyStart = wJs.indexOf('function identify(payload)');
    const identifyEnd = wJs.indexOf("w.addEventListener('message'");
    expect(identifyStart).toBeGreaterThan(-1);
    const identifySrc = wJs.slice(identifyStart, identifyEnd);
    expect(identifySrc).toContain('if (payload.lazy !== true) {\n      ensureIframe();\n    }');
    expect(identifySrc.match(/ensureIframe\(\)/g)?.length).toBe(1);
    const ensureMountStart = wJs.indexOf('function ensureMount()');
    const ensureMountEnd = wJs.indexOf('function ensureIframe()');
    const ensureMountSrc = wJs.slice(ensureMountStart, ensureMountEnd);
    expect(ensureMountSrc).not.toContain('ensureIframe()');
    expect(wJs.slice(wJs.indexOf('w.arcopsWidget = api;'))).not.toContain('ensureIframe()');
  });

  test('widget-frame.js supports live theme switching, guest session, email compose, and auth handoff', () => {
    const frameJs = readRepoFile('public/widget-frame.js');
    const frameCss = readRepoFile('public/widget-frame.css');

    expect(frameJs).toContain("data.type === 'arcops:widget:theme'");
    expect(frameJs).toContain('setAppearance(data.appearance)');
    expect(frameJs).toContain('var allowGuest = config.allowGuest === true;');
    expect(frameJs).toContain('arcops_ww_guest_');
    expect(frameJs).toContain('/api/widget/guest-session');
    expect(frameJs).toContain('}, 150);');
    expect(frameJs).toContain('allowAttachments: !isGuest');
    expect(frameJs).toContain('requireEmail: isGuest');
    expect(frameJs).toContain("'Your email'");
    expect(frameJs).toContain('verifiedAuthReceived = true');
    expect(frameJs).toContain('verifiedAuthIntended = true');
    expect(frameJs).toContain("data.type === 'arcops:widget:auth_intent'");
    expect(frameJs).toContain('function retryVerifiedAuth()');
    expect(frameJs).toContain('function requestVerifiedAuthRefresh()');
    expect(frameJs).toContain('verifiedAutoRefreshAttempted');
    expect(frameJs).toContain('guestAutoRetryAttempted');
    expect(frameJs).toContain('if (isGuest) {\n      clearSessionState(false);');
    expect(frameCss).toContain('.ww-guest-email-input');
    expect(frameCss).toMatch(
      /@media \(max-width: 520px\)[\s\S]*\.ww-guest-email-input[\s\S]*font-size: 16px/,
    );
    expect(frameJs).toContain('classifyLogoSurface');
    expect(frameJs).toContain('logo-fullbleed');
    expect(frameJs).toContain('logo-glass');
    expect(frameJs).toContain('logo-light-plate');
    expect(frameCss).toContain('.ww-logo.has-img.logo-fullbleed');
    expect(frameCss).toContain('.ww-logo.has-img.logo-glass');
    expect(frameCss).toContain('.ww-logo.has-img.logo-light-plate');
  });

  test('web-widget-settings.tsx exposes allow guest toggle mapped to requireVerifiedIdentity without em-dashes', () => {
    const src = readRepoFile('src/ui/site-dashboard/web-widget-settings.tsx');

    expect(src).toContain('Allow guest visitors (pre-sales)');
    expect(src).toContain('requireVerifiedIdentity: !allowGuest');
    expect(src).toContain('w.requireVerifiedIdentity === false');
    expect(src).not.toContain('\u2014');
  });
});
