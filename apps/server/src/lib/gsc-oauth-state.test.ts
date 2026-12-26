import { describe, expect, test } from 'bun:test';
import {
  buildGscOAuthStateCookie,
  createWorkspaceGscOAuthState,
  parseWorkspaceGscOAuthState,
} from './gsc-oauth-state';

const RANDOM = 'a'.repeat(48);

describe('GSC OAuth state', () => {
  test('uses Secure cookies for HTTPS and keeps local HTTP development usable', () => {
    expect(
      buildGscOAuthStateCookie(RANDOM, {
        url: 'http://localhost:8080/api/settings/integrations/gsc/connect',
        headers: {},
      }),
    ).toBe(`gsc_state=${RANDOM}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax`);
    expect(
      buildGscOAuthStateCookie(RANDOM, {
        url: 'http://arcops.internal/api/settings/integrations/gsc/connect',
        headers: { 'x-forwarded-proto': 'https' },
      }),
    ).toBe(`gsc_state=${RANDOM}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax; Secure`);
    expect(
      buildGscOAuthStateCookie(null, {
        url: 'https://arcops.cc/api/auth/google/callback',
        headers: {},
      }),
    ).toBe('gsc_state=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax; Secure');
  });

  test('round-trips a workspace-bound state with an optional site target', () => {
    const state = createWorkspaceGscOAuthState('org:alpha', 42);
    expect(parseWorkspaceGscOAuthState(state, state)).toEqual({ orgId: 'org:alpha', siteId: 42 });
  });

  test('rejects a workspace state when the cookie or site target is rewritten', () => {
    const state = createWorkspaceGscOAuthState('org-alpha', 42);
    expect(parseWorkspaceGscOAuthState(state.replace(/:42$/, ':43'), state)).toBeNull();
    const unsafe = state.replace(/:42$/, ':0');
    expect(parseWorkspaceGscOAuthState(unsafe, unsafe)).toBeNull();
  });
});
