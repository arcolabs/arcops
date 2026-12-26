import { describe, expect, it } from 'bun:test';

import {
  authContinueHref,
  loginHref,
  normalizeAuthReturnTo,
  readyWorkspaceDestination,
  selectedWorkspaceReturnTo,
} from '@/lib/auth-routing';

describe('authentication routing', () => {
  it('preserves an internal destination including search and hash', () => {
    expect(normalizeAuthReturnTo('/w/arco/sites/42/overview?period=30d#summary')).toBe(
      '/w/arco/sites/42/overview?period=30d#summary',
    );
  });

  it('rejects external, API, oversized, and auth-loop destinations', () => {
    expect(normalizeAuthReturnTo('https://example.com/account')).toBeUndefined();
    expect(normalizeAuthReturnTo('//example.com/account')).toBeUndefined();
    expect(normalizeAuthReturnTo('/api/auth/get-session')).toBeUndefined();
    expect(normalizeAuthReturnTo('/login?returnTo=%2Foverview')).toBeUndefined();
    expect(normalizeAuthReturnTo('/auth/continue')).toBeUndefined();
    expect(normalizeAuthReturnTo('/auth/continue/')).toBeUndefined();
    expect(normalizeAuthReturnTo('/select-workspace')).toBeUndefined();
    expect(normalizeAuthReturnTo(`/${'a'.repeat(2_048)}`)).toBeUndefined();
  });

  it('builds encoded continuation and login URLs from safe destinations only', () => {
    expect(
      authContinueHref({
        returnTo: '/w/arco/overview?period=7d',
        orgInvite: 'invite-1',
      }),
    ).toBe('/auth/continue?returnTo=%2Fw%2Farco%2Foverview%3Fperiod%3D7d&orgInvite=invite-1');
    expect(loginHref('/w/arco/overview?period=7d')).toBe(
      '/login?returnTo=%2Fw%2Farco%2Foverview%3Fperiod%3D7d',
    );
    expect(authContinueHref({ returnTo: 'https://example.com' })).toBe('/auth/continue');
  });

  it('restores a destination only when its workspace remains accessible', () => {
    const workspaces = [{ slug: 'arco' }, { slug: 'micor' }];
    expect(
      readyWorkspaceDestination({
        activeWorkspace: workspaces[0],
        workspaces,
        returnTo: '/w/micor/sites/7/overview',
      }),
    ).toBe('/w/micor/sites/7/overview');
    expect(
      readyWorkspaceDestination({
        activeWorkspace: workspaces[0],
        workspaces,
        returnTo: '/w/removed/sites/7/overview',
      }),
    ).toBe('/w/arco/overview');
  });

  it('keeps an explicit selection authoritative over a conflicting return target', () => {
    expect(
      selectedWorkspaceReturnTo({
        selectedWorkspace: { slug: 'arco' },
        returnTo: '/w/micor/sites/7/overview',
      }),
    ).toBeUndefined();
    expect(
      selectedWorkspaceReturnTo({
        selectedWorkspace: { slug: 'arco' },
        returnTo: '/w/arco/sites/7/overview',
      }),
    ).toBe('/w/arco/sites/7/overview');
    expect(
      selectedWorkspaceReturnTo({
        selectedWorkspace: { slug: 'arco' },
      }),
    ).toBeUndefined();
  });
});
