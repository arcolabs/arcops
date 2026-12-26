import { describe, it, expect } from 'bun:test';
import { isAutomatedCollectTraffic } from '@/lib/collect-bot-filter';

function baseInput(overrides: Partial<Parameters<typeof isAutomatedCollectTraffic>[0]> = {}) {
  return {
    rawUa:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    data: {
      type: 'pageview',
      screen_width: 1440,
      screen_height: 900,
    },
    browser: { name: 'Chrome', version: '130.0.0.0' },
    os: { name: 'macOS', version: '10.15.7' },
    device: { type: undefined },
    ...overrides,
  };
}

describe('isAutomatedCollectTraffic', () => {
  it('drops explicit bot, headless, and scanner User-Agents across all collect types', () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/125.0.0.0 Safari/537.36',
      'Playwright/1.49.0',
      'urlscan.io/1.0',
    ]) {
      expect(
        isAutomatedCollectTraffic(
          baseInput({
            rawUa: ua,
            data: { type: 'event', name: 'signup', utm_source: 'meta' },
          }),
        ),
      ).toBe(true);
    }
  });

  it('drops high-confidence automated pageview fingerprints without UTM', () => {
    // 800x600 classic headless viewport
    expect(
      isAutomatedCollectTraffic(
        baseInput({ data: { type: 'pageview', screen_width: 800, screen_height: 600 } }),
      ),
    ).toBe(true);

    // Square synthetic viewport (1366x1366)
    expect(
      isAutomatedCollectTraffic(
        baseInput({ data: { type: 'pageview', screen_width: 1366, screen_height: 1366 } }),
      ),
    ).toBe(true);

    // Zero screen dimensions
    expect(
      isAutomatedCollectTraffic(
        baseInput({ data: { type: 'pageview', screen_width: 0, screen_height: 0 } }),
      ),
    ).toBe(true);

    // Client headless hint
    expect(
      isAutomatedCollectTraffic(
        baseInput({ data: { type: 'pageview', screen_width: 1920, screen_height: 1080, hd: 1 } }),
      ),
    ).toBe(true);

    // Ancient Firefox 18 / Chrome 70
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          browser: { name: 'Mobile Firefox', version: '18.0' },
          os: { name: 'Android' },
        }),
      ),
    ).toBe(true);
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          browser: { name: 'Chrome', version: '70.0.0.0' },
        }),
      ),
    ).toBe(true);

    // Legacy WeChat 7.0.1 on desktop/large screen
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: { type: 'pageview', screen_width: 1600, screen_height: 1200 },
          browser: { name: 'WeChat', version: '7.0.1' },
          os: { name: 'Android' },
        }),
      ),
    ).toBe(true);

    // Palo Alto Networks exact Chrome scanner version
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: { type: 'pageview', screen_width: 1920, screen_height: 1080 },
          browser: { name: 'Chrome', version: '117.0.5938.132' },
        }),
      ),
    ).toBe(true);
  });

  it('allows real visitors, tablets, UTM-tagged hits, non-pageview events, and missing metadata', () => {
    // Real desktop
    expect(isAutomatedCollectTraffic(baseInput())).toBe(false);

    // Real iPhone
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: { type: 'pageview', screen_width: 390, screen_height: 844 },
          browser: { name: 'Mobile Safari', version: '18.0' },
          os: { name: 'iOS', version: '18.0' },
          device: { type: 'mobile' },
        }),
      ),
    ).toBe(false);

    // Real iPad / Android tablet / DeX (>= 1200px wide) — explicitly preserved
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: { type: 'pageview', screen_width: 1280, screen_height: 800 },
          browser: { name: 'Mobile Chrome', version: '130.0.0.0' },
          os: { name: 'Android', version: '14' },
          device: { type: 'tablet' },
        }),
      ),
    ).toBe(false);

    // UTM-tagged pageview preserved even on 800x600 or hd: 1
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: {
            type: 'pageview',
            screen_width: 800,
            screen_height: 600,
            hd: 1,
            utm_source: 'meta',
          },
        }),
      ),
    ).toBe(false);

    // Event and identify types preserved even on 800x600
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: { type: 'event', name: 'checkout_started', screen_width: 800, screen_height: 600 },
        }),
      ),
    ).toBe(false);
    expect(
      isAutomatedCollectTraffic(
        baseInput({
          data: { type: 'identify', user: { id: 'u1' }, screen_width: 800, screen_height: 600 },
        }),
      ),
    ).toBe(false);

    // Empty UA and missing screen dimensions preserved
    expect(
      isAutomatedCollectTraffic({
        rawUa: '',
        data: { type: 'pageview' },
        browser: {},
        os: {},
        device: {},
      }),
    ).toBe(false);
  });
});
