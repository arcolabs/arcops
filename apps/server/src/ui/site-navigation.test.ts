import { describe, expect, test } from 'bun:test';
import { canonicalSiteView, SITE_VIEWS } from './site-navigation';

describe('V2 control plane site navigation', () => {
  test('contains the control plane top-level entries in order', () => {
    expect(SITE_VIEWS).toEqual(['overview', 'inbox', 'social', 'reports', 'context', 'settings']);
  });
  test('redirects retired views to the nearest control plane destination', () => {
    for (const view of ['mika', 'mail']) expect(canonicalSiteView(view)).toBe('inbox');
    for (const view of ['employee', 'calendar', 'agent', 'work'])
      expect(canonicalSiteView(view)).toBe('overview');
    for (const view of [
      'traffic',
      'campaigns',
      'funnels',
      'revenue',
      'analytics',
      'search-console',
    ])
      expect(canonicalSiteView(view)).toBe('reports');
    expect(canonicalSiteView('integrations')).toBe('settings');
    expect(canonicalSiteView('billing')).toBe('settings');
    expect(canonicalSiteView('context')).toBe('context');
    expect(canonicalSiteView('overview')).toBe('overview');
    expect(canonicalSiteView(undefined)).toBe('overview');
  });
});
