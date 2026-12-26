import { describe, expect, test } from 'bun:test';

import {
  isBootstrapFirstAdminUser,
  isSelfHostedMode,
  resolveCrossSubDomainCookiePolicy,
  shouldEnforceInviteOnly,
} from '@/lib/auth-policy';

describe('isSelfHostedMode', () => {
  test('returns true only for ARCOPS_SELF_HOSTED=1 or true', () => {
    expect(isSelfHostedMode({})).toBe(false);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: '0' })).toBe(false);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: 'false' })).toBe(false);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: '1' })).toBe(true);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: 'true' })).toBe(true);
  });
});

describe('resolveCrossSubDomainCookiePolicy', () => {
  test('defaults to host-only cookies when AUTH_COOKIE_DOMAIN is unset', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://arcops.cc',
        authCookieDomain: undefined,
        selfHosted: false,
      }),
    ).toEqual({ enabled: false });
  });

  test('forces host-only cookies in self-hosted mode even if AUTH_COOKIE_DOMAIN is set', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://ops.example.com',
        authCookieDomain: 'ops.example.com',
        selfHosted: true,
      }),
    ).toEqual({ enabled: false });
  });

  test('enables cross-subdomain cookies when configured domain matches baseURL host or parent', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://arcops.cc',
        authCookieDomain: 'arcops.cc',
        selfHosted: false,
      }),
    ).toEqual({ enabled: true, domain: 'arcops.cc' });

    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://app.example.com:8443',
        authCookieDomain: '.EXAMPLE.COM',
        selfHosted: false,
      }),
    ).toEqual({ enabled: true, domain: 'example.com' });
  });

  test('disables cross-subdomain cookies when baseURL does not match configured domain', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://evil-arcops.cc',
        authCookieDomain: 'arcops.cc',
        selfHosted: false,
      }),
    ).toEqual({ enabled: false });
  });
});

describe('self-hosted first-admin bootstrap invite bypass', () => {
  test('bypasses INVITE_ONLY when self-hosted and user table is empty', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '1',
        selfHosted: true,
        hasExistingUsers: false,
      }),
    ).toBe(false);
  });

  test('enforces INVITE_ONLY once at least one user exists in self-hosted mode', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '1',
        selfHosted: true,
        hasExistingUsers: true,
      }),
    ).toBe(true);
  });

  test('enforces INVITE_ONLY even on empty user table when not self-hosted', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '1',
        selfHosted: false,
        hasExistingUsers: false,
      }),
    ).toBe(true);
  });

  test('leaves invite gate off when INVITE_ONLY is unset or 0', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: undefined,
        selfHosted: true,
        hasExistingUsers: true,
      }),
    ).toBe(false);
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '0',
        selfHosted: false,
        hasExistingUsers: true,
      }),
    ).toBe(false);
  });

  test('identifies only the earliest self-hosted user as the bootstrap first admin', () => {
    expect(
      isBootstrapFirstAdminUser({
        selfHosted: true,
        userId: 'user-1',
        oldestUsers: [{ id: 'user-1' }],
      }),
    ).toBe(true);
    expect(
      isBootstrapFirstAdminUser({
        selfHosted: true,
        userId: 'user-2',
        oldestUsers: [{ id: 'user-1' }],
      }),
    ).toBe(false);
    expect(
      isBootstrapFirstAdminUser({
        selfHosted: false,
        userId: 'user-1',
        oldestUsers: [{ id: 'user-1' }],
      }),
    ).toBe(false);
  });
});
