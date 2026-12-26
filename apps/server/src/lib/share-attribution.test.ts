import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { authContinueHref } from '@/lib/auth-routing';
import {
  buildShareReportCtaSearch,
  clearShareAttribution,
  extractShareAttribution,
  extractShareAttributionFromPath,
  mergeShareAttributionIntoReturnTo,
  persistShareAttribution,
  readShareAttribution,
  recordShareReportConversion,
  recordShareReportCtaClick,
} from '@/lib/share-attribution';

type FakeWindow = {
  sessionStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
  };
  ts?: {
    identify?: (...args: unknown[]) => void;
    track?: (...args: unknown[]) => void;
    q?: unknown[][];
  };
};

function installFakeWindow(initialStorage: Record<string, string> = {}): {
  storage: Map<string, string>;
  win: FakeWindow;
} {
  const storage = new Map<string, string>(Object.entries(initialStorage));
  const win: FakeWindow = {
    sessionStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v);
      },
      removeItem: (k) => {
        storage.delete(k);
      },
    },
  };
  (globalThis as unknown as { window?: FakeWindow }).window = win;
  return { storage, win };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: FakeWindow }).window;
});

describe('share report attribution (ARC-126)', () => {
  it('builds CTA search params using only non-secret share_id, target domain, and UTMs (never raw token)', () => {
    const search = buildShareReportCtaSearch({
      shareUid: 'sl_999',
      domain: 'https://Example.com/',
      website: 'example.com',
      audit: true,
    });
    expect(search).toEqual({
      website: 'example.com',
      audit: true,
      share_id: 'sl_999',
      share_domain: 'example.com',
      utm_source: 'share',
      utm_medium: 'shared_report',
      utm_campaign: 'sl_999',
      utm_content: 'example.com',
    });
    expect('share_token' in search).toBe(false);
  });

  it('sanitizes and extracts valid share attribution search params while ignoring unknown/invalid keys', () => {
    expect(
      extractShareAttribution({
        share_token: 's_f_secret_bearer_token',
        share_id: 'sl_ok_1',
        share_domain: 'https://Sub.Domain.com/path?foo=1',
        utm_source: 'share',
        utm_medium: 'shared_report',
        utm_campaign: 'sl_ok_1',
      }),
    ).toEqual({
      share_id: 'sl_ok_1',
      share_domain: 'sub.domain.com',
      utm_source: 'share',
      utm_medium: 'shared_report',
      utm_campaign: 'sl_ok_1',
    });

    expect(
      extractShareAttributionFromPath(
        '/onboarding?website=acme.io&share_id=sl_77&share_domain=acme.io&utm_source=share',
      ),
    ).toEqual({
      share_id: 'sl_77',
      share_domain: 'acme.io',
      utm_source: 'share',
    });
  });

  it('propagates share attribution across onboarding -> login -> auth/continue returnTo URLs', () => {
    const share = buildShareReportCtaSearch({
      shareUid: 'sl_42',
      domain: 'acme.io',
      website: 'acme.io',
      audit: true,
    });
    const returnTo = mergeShareAttributionIntoReturnTo('/onboarding?plan=starter', share);
    expect(returnTo).toBe(
      '/onboarding?plan=starter&share_id=sl_42&share_domain=acme.io&utm_source=share&utm_medium=shared_report&utm_campaign=sl_42&utm_content=acme.io',
    );
    expect(authContinueHref({ returnTo })).toBe(
      `/auth/continue?returnTo=${encodeURIComponent(returnTo!)}`,
    );
    expect(authContinueHref({ share })).toBe(
      '/auth/continue?share_id=sl_42&share_domain=acme.io&utm_source=share&utm_medium=shared_report&utm_campaign=sl_42&utm_content=acme.io',
    );
    // Rejects unsafe open redirects even with attribution present
    expect(mergeShareAttributionIntoReturnTo('https://evil.example', share)).toBeUndefined();
  });

  it('queues CTA clicks before t.js loads, attributes explicit conversions, and blocks passive/stale-storage fallback', () => {
    const { win } = installFakeWindow();

    recordShareReportCtaClick({
      cta: 'claim_and_fix',
      shareUid: 'sl_1',
      domain: 'acme.io',
      targetPath: '/onboarding',
    });

    expect(win.ts?.q).toEqual([
      [
        'track',
        'share_report_cta_clicked',
        {
          cta: 'claim_and_fix',
          share_id: 'sl_1',
          target_domain: 'acme.io',
          target_path: '/onboarding',
        },
      ],
    ]);
    expect(readShareAttribution()).toMatchObject({
      share_id: 'sl_1',
      share_domain: 'acme.io',
    });

    const calls: Array<{ fn: string; args: unknown[] }> = [];
    win.ts = {
      identify: (...args) => calls.push({ fn: 'identify', args }),
      track: (...args) => calls.push({ fn: 'track', args }),
    };

    // Returning login without explicit URL attribution must NOT consume stale sessionStorage when allowStorageFallback=false.
    expect(
      recordShareReportConversion({
        userId: 'user_returning',
        workspaceId: 'org_existing',
        allowStorageFallback: false,
      }),
    ).toBe(false);
    expect(calls).toEqual([]);

    // Explicit attribution carried through the flow records conversion once and clears storage.
    const recorded = recordShareReportConversion({
      userId: 'user_1',
      email: 'founder@acme.io',
      workspaceId: 'org_1',
      workspaceSlug: 'acme',
      siteId: 99,
      websiteDomain: 'acme.io',
      createdSite: true,
      attribution: {
        share_id: 'sl_1',
        share_domain: 'acme.io',
        utm_source: 'share',
        utm_medium: 'shared_report',
        utm_campaign: 'sl_1',
      },
      allowStorageFallback: false,
    });
    expect(recorded).toBe(true);
    expect(calls).toEqual([
      {
        fn: 'identify',
        args: [
          {
            user: { id: 'user_1', email: 'founder@acme.io' },
            account: { id: 'org_1' },
          },
        ],
      },
      {
        fn: 'track',
        args: [
          'share_report_signup_attributed',
          {
            share_id: 'sl_1',
            share_domain: 'acme.io',
            target_domain: 'acme.io',
            workspace_id: 'org_1',
            workspace_slug: 'acme',
            site_id: 99,
            created_site: true,
            utm_source: 'share',
            utm_medium: 'shared_report',
            utm_campaign: 'sl_1',
          },
        ],
      },
    ]);

    // Storage is cleared after conversion, and replay in same session dedupes.
    expect(readShareAttribution()).toEqual({});
    persistShareAttribution({ share_id: 'sl_1', share_domain: 'acme.io' });
    expect(
      recordShareReportConversion({
        userId: 'user_1',
        workspaceId: 'org_1',
        attribution: { share_id: 'sl_1', share_domain: 'acme.io' },
        allowStorageFallback: false,
      }),
    ).toBe(false);
    clearShareAttribution();
  });

  it('never leaks raw share_token, never persists on passive report view, and guards routes cleanly', () => {
    const routesRoot = path.join(import.meta.dir, '../routes');
    const shareRoute = readFileSync(path.join(routesRoot, 's.$token.tsx'), 'utf8');
    const continueRoute = readFileSync(path.join(routesRoot, 'auth/continue.tsx'), 'utf8');
    const onboardingRoute = readFileSync(path.join(routesRoot, 'onboarding.tsx'), 'utf8');
    const attributionModule = readFileSync(
      path.join(import.meta.dir, 'share-attribution.ts'),
      'utf8',
    );

    expect(attributionModule).not.toContain('share_token');
    expect(shareRoute).not.toContain('persistShareAttribution');
    expect(shareRoute).not.toContain('share_token');

    const earlyReturnIdx = shareRoute.indexOf('if (!bootstrap)');
    const lastUseEffectIdx = shareRoute.lastIndexOf('useEffect(');
    expect(earlyReturnIdx).toBeGreaterThan(-1);
    expect(lastUseEffectIdx).toBeGreaterThan(-1);
    expect(lastUseEffectIdx).toBeLessThan(earlyReturnIdx);

    expect(continueRoute).toContain(
      "const readyTargetOnboarding = Boolean(returnTo?.startsWith('/onboarding?'));",
    );
    expect(continueRoute).toContain('allowStorageFallback: false');
    expect(onboardingRoute).toContain('Boolean(bootstrapError)');
    expect(onboardingRoute).toContain('allowStorageFallback: false');
  });
});
