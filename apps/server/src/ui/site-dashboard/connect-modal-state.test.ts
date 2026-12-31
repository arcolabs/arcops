import { describe, expect, test } from 'bun:test';

import { normalizeSiteIntegrationProvider } from '@/ui/site-integration-nav';
import {
  connectModalHash,
  normalizeConnectHashSlug,
  pickOAuthCallbackSearch,
  resolveConnectAppsTargetSiteId,
  resolveLegacySiteIntegrationRedirect,
  resolvePreservedHash,
  syncConnectAppsSelectedProductId,
} from './connect-modal-state';

describe('connect-modal-state', () => {
  test('resets selected product on close and reopen even when targetSiteId is unchanged', () => {
    // Open on product A (10), user switches inside modal to product B (20), then closes.
    const afterClose = syncConnectAppsSelectedProductId({
      open: false,
      targetSiteId: 10,
      currentSelectedProductId: 20,
    });
    expect(afterClose).toBe(10);

    // Reopen on product A (10) -> must stay 10, never revert to B (20).
    const afterReopen = syncConnectAppsSelectedProductId({
      open: true,
      targetSiteId: 10,
      currentSelectedProductId: afterClose,
    });
    expect(afterReopen).toBe(10);
  });

  test('overrides stale selected product when reopened directly with a valid targetSiteId', () => {
    expect(
      syncConnectAppsSelectedProductId({
        open: true,
        targetSiteId: 10,
        currentSelectedProductId: 20,
      }),
    ).toBe(10);
  });

  test('preserves current selection when open and targetSiteId is non-positive', () => {
    expect(
      syncConnectAppsSelectedProductId({
        open: true,
        targetSiteId: 0,
        currentSelectedProductId: 20,
      }),
    ).toBe(20);
  });

  test('clears stale selection on close when targetSiteId is non-positive', () => {
    expect(
      syncConnectAppsSelectedProductId({
        open: false,
        targetSiteId: 0,
        currentSelectedProductId: 20,
      }),
    ).toBe(0);
  });

  test('resolves explicit targetSiteId over currentSiteId with safe fallbacks', () => {
    expect(
      resolveConnectAppsTargetSiteId({
        explicitTargetSiteId: 20,
        currentSiteId: 10,
      }),
    ).toBe(20);
    expect(
      resolveConnectAppsTargetSiteId({
        explicitTargetSiteId: null,
        currentSiteId: 10,
      }),
    ).toBe(10);
    expect(
      resolveConnectAppsTargetSiteId({
        explicitTargetSiteId: 0,
        currentSiteId: 10,
      }),
    ).toBe(10);
    expect(
      resolveConnectAppsTargetSiteId({
        explicitTargetSiteId: null,
        currentSiteId: Number.NaN,
      }),
    ).toBe(0);
    expect(
      resolveConnectAppsTargetSiteId({
        explicitTargetSiteId: -5,
        currentSiteId: 0,
      }),
    ).toBe(0);
  });

  test('normalizes Connect Apps slugs and modal hashes including web-widget aliases', () => {
    expect(normalizeConnectHashSlug('web-widget')).toBe('web-widget');
    expect(normalizeConnectHashSlug('web_widget')).toBe('web-widget');
    expect(normalizeConnectHashSlug('widget')).toBe('web-widget');
    expect(normalizeConnectHashSlug('  WEB_WIDGET  ')).toBe('web-widget');
    expect(normalizeConnectHashSlug('google-search-console')).toBe('gsc');
    expect(normalizeConnectHashSlug('arcops-tracker')).toBe('arcops_tracker');
    expect(normalizeConnectHashSlug('discord')).toBe('discord');
    expect(normalizeConnectHashSlug('   ')).toBeNull();
    expect(normalizeConnectHashSlug(null)).toBeNull();

    expect(connectModalHash('web_widget')).toBe('connect=web-widget');
    expect(connectModalHash('web-widget')).toBe('connect=web-widget');
    expect(connectModalHash('discord')).toBe('connect=discord');
    expect(connectModalHash(null)).toBe('connect');
    expect(connectModalHash('')).toBe('connect');
  });

  test('resolves legacy site integration redirects cleanly', () => {
    expect(resolveLegacySiteIntegrationRedirect('email')).toEqual({ kind: 'keep-email' });
    expect(resolveLegacySiteIntegrationRedirect('notifications')).toEqual({
      kind: 'workspace-notifications',
    });
    expect(resolveLegacySiteIntegrationRedirect(undefined)).toEqual({
      kind: 'connect-modal',
      view: 'overview',
      hash: 'connect',
    });
    expect(resolveLegacySiteIntegrationRedirect('web-widget')).toEqual({
      kind: 'connect-modal',
      view: 'overview',
      hash: 'connect=web-widget',
    });
    expect(resolveLegacySiteIntegrationRedirect('web_widget')).toEqual({
      kind: 'connect-modal',
      view: 'overview',
      hash: 'connect=web-widget',
    });
    expect(resolveLegacySiteIntegrationRedirect('discord')).toEqual({
      kind: 'connect-modal',
      view: 'overview',
      hash: 'connect=discord',
    });
    expect(resolveLegacySiteIntegrationRedirect('google-search-console')).toEqual({
      kind: 'connect-modal',
      view: 'overview',
      hash: 'connect=gsc',
    });
  });

  test('picks only OAuth callback search keys during redirect', () => {
    expect(
      pickOAuthCallbackSearch({
        provider: 'google-search-console',
        gsc_connected: '1',
        github_error: 'denied',
        bing: 'error',
        code: 'credential_writes_frozen',
        unrelated: 'ignored',
        empty: '',
      }),
    ).toEqual({
      gsc_connected: '1',
      github_error: 'denied',
      bing: 'error',
      code: 'credential_writes_frozen',
    });
    expect(pickOAuthCallbackSearch({ gsc_connected: 1 })).toEqual({ gsc_connected: '1' });
    expect(pickOAuthCallbackSearch({})).toEqual({});
  });

  test('normalizes web_widget and widget aliases in site-integration-nav', () => {
    expect(normalizeSiteIntegrationProvider('web-widget')).toBe('web-widget');
    expect(normalizeSiteIntegrationProvider('web_widget')).toBe('web-widget');
    expect(normalizeSiteIntegrationProvider('widget')).toBe('web-widget');
  });

  test('preserves router hash over empty window hash during legacy redirects', () => {
    expect(resolvePreservedHash('connect=discord', '')).toBe('connect=discord');
    expect(resolvePreservedHash('#connect=gsc', '')).toBe('connect=gsc');
    expect(resolvePreservedHash('', '#connect=discord')).toBe('connect=discord');
    expect(resolvePreservedHash(undefined, '#connect=web-widget')).toBe('connect=web-widget');
    expect(resolvePreservedHash('', '')).toBeUndefined();
    expect(resolvePreservedHash('   ', '   ')).toBeUndefined();
  });
});
